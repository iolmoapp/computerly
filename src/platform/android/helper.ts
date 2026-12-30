import { spawn, execFile as execFileCallback, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const COMMAND_TIMEOUT_MS = 15_000;
const DEVICE_DEX_PATH = "/data/local/tmp/computerly-android-bridge.dex";
const UI_AUTOMATION_MAIN = "dev.iolmoapp.computerly.bridge.UiAutomationMain";

export const ANDROID_HELPER_PROTOCOL_VERSION = 1;
export const ANDROID_DEFAULT_PORT = Number(process.env.COMPUTERLY_ANDROID_PORT) || 17421;
export const ANDROID_DEFAULT_HOST = process.env.COMPUTERLY_ANDROID_HOST?.trim() || "127.0.0.1";
export const ANDROID_DEX_PATH =
	process.env.COMPUTERLY_ANDROID_DEX_PATH?.trim() ||
	path.join(PACKAGE_ROOT, "prebuilt", "android", "android-bridge.dex");

export type AndroidTransportMode = "auto" | "service" | "adb" | "shizuku";

interface Pending<T> {
	resolve(value: T): void;
	reject(error: Error): void;
	timer: NodeJS.Timeout;
}

async function exists(filePath: string): Promise<boolean> {
	try {
		await access(filePath, fsConstants.F_OK);
		return true;
	} catch {
		return false;
	}
}

export async function resolveAdbBinary(): Promise<string | undefined> {
	const candidates = [
		process.env.COMPUTERLY_ADB_PATH?.trim(),
		process.env.ANDROID_HOME && path.join(process.env.ANDROID_HOME, "platform-tools", "adb"),
		process.env.ANDROID_SDK_ROOT && path.join(process.env.ANDROID_SDK_ROOT, "platform-tools", "adb"),
		path.join(os.homedir(), "Library", "Android", "sdk", "platform-tools", "adb"),
		path.join(os.homedir(), "Android", "Sdk", "platform-tools", "adb"),
		"/opt/homebrew/bin/adb",
		"/usr/local/bin/adb",
		"/usr/bin/adb",
	].filter((value): value is string => Boolean(value));
	for (const candidate of candidates) {
		if (await exists(candidate)) return candidate;
	}
	try {
		await execFile("adb", ["version"], { timeout: 2_000 });
		return "adb";
	} catch {
		return undefined;
	}
}

function adbPrefixArgs(): string[] {
	const serial = process.env.COMPUTERLY_ANDROID_SERIAL?.trim();
	return serial ? ["-s", serial] : [];
}

function configuredMode(): AndroidTransportMode {
	const raw = process.env.COMPUTERLY_ANDROID_MODE?.trim().toLowerCase();
	if (raw === "service" || raw === "adb" || raw === "shizuku") return raw;
	return "auto";
}

/**
 * Dual-transport Android accessibility helper client:
 *  1. `service` (default on-device for Paseolly): loopback TCP 127.0.0.1:17421 to
 *     `Computerly.apk` (`ComputerlyAccessibilityService`) — zero root, zero ADB, zero Shizuku.
 *  2. `adb` / `shizuku`: persistent `app_process` process running `android-bridge.dex`
 *     (`UiAutomationMain`) over stdin/stdout JSONL for USB/wireless ADB or Shizuku `rish`.
 */
export class AndroidHelperClient {
	private activeTransport?: "service" | "process";
	private child?: ChildProcessWithoutNullStreams;
	private buffer = "";
	private pending = new Map<string, Pending<unknown>>();
	private dexPushed = false;
	private forwarded = false;

	dispose(): void {
		this.rejectPending(new Error("Android helper closed because the Computerly session ended."));
		const child = this.child;
		this.child = undefined;
		this.activeTransport = undefined;
		if (!child) return;
		child.stdin.destroy();
		child.stdout.destroy();
		child.stderr.destroy();
		child.kill("SIGTERM");
		child.unref();
	}

	private rejectPending(error: Error): void {
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
		this.buffer = "";
	}

	private async tcpCommand<T>(cmd: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
		if (signal?.aborted) throw new Error("Operation aborted.");
		return await new Promise<T>((resolve, reject) => {
			const id = randomUUID();
			const socket = net.createConnection({ host: ANDROID_DEFAULT_HOST, port: ANDROID_DEFAULT_PORT });
			let buffer = "";
			const timer = setTimeout(() => {
				socket.destroy();
				reject(new Error(`Android service command '${cmd}' timed out after ${timeoutMs}ms.`));
			}, timeoutMs);
			const cleanup = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			};
			const onAbort = () => {
				socket.destroy();
				cleanup();
				reject(new Error("Operation aborted."));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			socket.setEncoding("utf8");
			socket.on("connect", () => {
				socket.write(`${JSON.stringify({ protocolVersion: ANDROID_HELPER_PROTOCOL_VERSION, id, cmd, args })}\n`);
			});
			socket.on("data", (chunk) => {
				buffer += chunk;
				const newline = buffer.indexOf("\n");
				if (newline < 0) return;
				cleanup();
				socket.end();
				try {
					const parsed = JSON.parse(buffer.slice(0, newline));
					if (parsed.protocolVersion !== ANDROID_HELPER_PROTOCOL_VERSION) {
						reject(new Error(`Android helper protocol mismatch: expected ${ANDROID_HELPER_PROTOCOL_VERSION}, got ${parsed.protocolVersion ?? "unknown"}.`));
					} else if (parsed.ok === true) {
						resolve(parsed.result as T);
					} else {
						const err = new Error(parsed.error?.message ?? `Android helper command '${cmd}' failed.`) as Error & { code?: string };
						err.code = parsed.error?.code;
						reject(err);
					}
				} catch (error) {
					reject(error instanceof Error ? error : new Error(String(error)));
				}
			});
			socket.on("error", (error) => {
				cleanup();
				reject(error);
			});
		});
	}

	private async probeService(signal?: AbortSignal): Promise<boolean> {
		try {
			await this.tcpCommand("diagnostics", {}, 1_200, signal);
			return true;
		} catch {
			return false;
		}
	}

	private async tryAdbForward(): Promise<boolean> {
		if (this.forwarded || process.platform === "android") return false;
		const adb = await resolveAdbBinary();
		if (!adb) return false;
		try {
			await execFile(adb, [...adbPrefixArgs(), "forward", `tcp:${ANDROID_DEFAULT_PORT}`, `tcp:${ANDROID_DEFAULT_PORT}`], { timeout: 3_000 });
			this.forwarded = true;
			return true;
		} catch {
			return false;
		}
	}

	private async startPersistentDex(mode: "adb" | "shizuku", signal?: AbortSignal): Promise<ChildProcessWithoutNullStreams> {
		if (this.child && this.child.exitCode === null && !this.child.killed) return this.child;
		if (signal?.aborted) throw new Error("Operation aborted.");
		if (!(await exists(ANDROID_DEX_PATH))) {
			throw new Error(`Android UiAutomation DEX not found at ${ANDROID_DEX_PATH}. Run 'computerly build --platform android' first.`);
		}

		let child: ChildProcessWithoutNullStreams;
		if (mode === "adb") {
			const adb = await resolveAdbBinary();
			if (!adb) throw new Error("adb binary not found. Set ANDROID_HOME or COMPUTERLY_ADB_PATH.");
			const prefix = adbPrefixArgs();
			if (!this.dexPushed) {
				await execFile(adb, [...prefix, "push", ANDROID_DEX_PATH, DEVICE_DEX_PATH], { timeout: 10_000 });
				// Android 14+ refuses app_process DEX loading if the DEX file is writable.
				await execFile(adb, [...prefix, "shell", "chmod", "444", DEVICE_DEX_PATH], { timeout: 5_000 });
				this.dexPushed = true;
			}
			const remoteCmd = `ANDROID_DATA=/data/local/tmp CLASSPATH=${DEVICE_DEX_PATH} app_process /system/bin ${UI_AUTOMATION_MAIN}`;
			child = spawn(adb, [...prefix, "shell", remoteCmd], { stdio: ["pipe", "pipe", "pipe"] });
		} else {
			const rish = process.env.COMPUTERLY_ANDROID_RISH_PATH?.trim() || "/data/local/tmp/rish";
			if (!(await exists(rish))) {
				throw new Error(`Shizuku rish wrapper not found at ${rish}.`);
			}
			const dexOnDevice = (await exists(DEVICE_DEX_PATH)) ? DEVICE_DEX_PATH : ANDROID_DEX_PATH;
			const remoteCmd = `ANDROID_DATA=/data/local/tmp CLASSPATH=${dexOnDevice} app_process /system/bin ${UI_AUTOMATION_MAIN}`;
			child = spawn(rish, ["-c", remoteCmd], { stdio: ["pipe", "pipe", "pipe"] });
		}

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdin.setDefaultEncoding("utf8");
		child.stdout.on("data", (chunk: string) => this.onProcessStdout(chunk));
		let stderrBuf = "";
		child.stderr.on("data", (chunk: string) => {
			stderrBuf = (stderrBuf + chunk).slice(-1024);
		});
		child.on("exit", (code, signalName) => {
			if (this.child !== child) return;
			this.child = undefined;
			this.activeTransport = undefined;
			const detail = stderrBuf.trim() ? `: ${stderrBuf.trim()}` : "";
			this.rejectPending(new Error(`Android UiAutomation helper exited${signalName ? ` on ${signalName}` : ` with code ${code ?? "unknown"}`}${detail}`));
		});
		child.on("error", (error) => {
			if (this.child !== child) return;
			this.child = undefined;
			this.activeTransport = undefined;
			this.rejectPending(error);
		});
		this.child = child;
		this.buffer = "";
		return await new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
			child.once("spawn", () => resolve(child));
			child.once("error", reject);
		});
	}

	private onProcessStdout(chunk: string): void {
		this.buffer += chunk;
		for (;;) {
			const newline = this.buffer.indexOf("\n");
			if (newline < 0) return;
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (!line) continue;
			let parsed: any;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue;
			}
			const pending = this.pending.get(parsed.id);
			if (!pending) continue;
			this.pending.delete(parsed.id);
			clearTimeout(pending.timer);
			if (parsed.protocolVersion !== ANDROID_HELPER_PROTOCOL_VERSION) {
				pending.reject(new Error(`Android helper protocol mismatch: expected ${ANDROID_HELPER_PROTOCOL_VERSION}, got ${parsed.protocolVersion ?? "unknown"}.`));
			} else if (parsed.ok === true) {
				pending.resolve(parsed.result);
			} else {
				const err = new Error(parsed.error?.message ?? "Android helper command failed.") as Error & { code?: string };
				err.code = parsed.error?.code;
				pending.reject(err);
			}
		}
	}

	private async processCommand<T>(cmd: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
		const child = this.child;
		if (!child || child.exitCode !== null || child.killed) {
			throw new Error("Android UiAutomation helper process is not running.");
		}
		const id = randomUUID();
		return await new Promise<T>((resolve, reject) => {
			const onAbort = () => {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(new Error("Operation aborted."));
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				this.pending.delete(id);
				reject(new Error(`Android helper command '${cmd}' timed out after ${timeoutMs}ms.`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (value) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(value as T);
				},
				reject: (error) => {
					signal?.removeEventListener("abort", onAbort);
					reject(error);
				},
				timer,
			});
			signal?.addEventListener("abort", onAbort, { once: true });
			child.stdin.write(`${JSON.stringify({ protocolVersion: ANDROID_HELPER_PROTOCOL_VERSION, id, cmd, args })}\n`, (error) => {
				if (!error) return;
				signal?.removeEventListener("abort", onAbort);
				this.pending.delete(id);
				clearTimeout(timer);
				reject(error);
			});
		});
	}

	async ensureTransport(signal?: AbortSignal): Promise<"service" | "process"> {
		if (this.activeTransport === "service") return "service";
		if (this.activeTransport === "process" && this.child && this.child.exitCode === null && !this.child.killed) {
			return "process";
		}
		const mode = configuredMode();

		if (mode === "service" || mode === "auto") {
			if (await this.probeService(signal)) {
				this.activeTransport = "service";
				return "service";
			}
			if (await this.tryAdbForward()) {
				if (await this.probeService(signal)) {
					this.activeTransport = "service";
					return "service";
				}
			}
			if (mode === "service") {
				throw new Error(
					`Paseolly Computerly AccessibilityService is not reachable at ${ANDROID_DEFAULT_HOST}:${ANDROID_DEFAULT_PORT}. Enable "Paseolly Computerly" in Android Settings → Accessibility.`,
				);
			}
		}

		if (mode === "adb" || (mode === "auto" && process.platform !== "android")) {
			await this.startPersistentDex("adb", signal);
			this.activeTransport = "process";
			return "process";
		}

		if (mode === "shizuku" || (mode === "auto" && process.platform === "android")) {
			if (await exists(process.env.COMPUTERLY_ANDROID_RISH_PATH?.trim() || "/data/local/tmp/rish")) {
				await this.startPersistentDex("shizuku", signal);
				this.activeTransport = "process";
				return "process";
			}
		}

		throw new Error(
			`Android accessibility bridge is unavailable. Enable "Paseolly Computerly" in Android Settings → Accessibility (binds ${ANDROID_DEFAULT_HOST}:${ANDROID_DEFAULT_PORT} inside Paseolly), or connect via USB adb / Shizuku.`,
		);
	}

	async command<T>(cmd: string, args: Record<string, unknown> = {}, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T> {
		const timeoutMs = options?.timeoutMs ?? COMMAND_TIMEOUT_MS;
		const transport = await this.ensureTransport(options?.signal);
		if (transport === "service") {
			try {
				return await this.tcpCommand<T>(cmd, args, timeoutMs, options?.signal);
			} catch (error) {
				this.activeTransport = undefined;
				throw error;
			}
		}
		return await this.processCommand<T>(cmd, args, timeoutMs, options?.signal);
	}
}

export const androidHelper = new AndroidHelperClient();
