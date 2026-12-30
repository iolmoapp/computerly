#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));

function registerTsLoader() {
	module.registerHooks({
		load(url, context, nextLoad) {
			if (url.startsWith("file://") && url.endsWith(".ts")) {
				const filePath = fileURLToPath(url);
				const source = fs.readFileSync(filePath, "utf8");
				return {
					format: "module",
					source: module.stripTypeScriptTypes(source, { mode: "transform", sourceUrl: filePath }),
					shortCircuit: true,
				};
			}
			return nextLoad(url, context);
		},
	});
}

function runScript(scriptRelPath, extraArgs) {
	const child = spawn(process.execPath, ["--no-warnings", path.join(pkgRoot, scriptRelPath), ...extraArgs], {
		stdio: "inherit",
	});
	child.on("exit", (code, signal) => {
		if (signal) process.kill(process.pid, signal);
		process.exit(code ?? 0);
	});
}

function printHelp() {
	console.log(`computerly v${pkg.version} — standalone desktop, Android & browser automation MCP

Usage:
  computerly mcp                 Start the stdio MCP server
  computerly setup [args]        Compile, sign, and install ~/Applications/Computerly.app
  computerly build [args]        Build native helper binary (--platform darwin|windows|linux|android)
  computerly register-mcp        Register Computerly MCP across Paseo / provider configs (--all for all 6)
  computerly status              Show helper diagnostics & permissions (macOS or Android)
  computerly permissions         Register Computerly.app in macOS Privacy & Security panes & check status
  computerly restart             Restart the Computerly.app background helper daemon
  computerly --version           Print version`);
}

const [cmd, ...rest] = process.argv.slice(2);

if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
	printHelp();
	process.exit(0);
}

if (cmd === "-v" || cmd === "--version" || cmd === "version") {
	console.log(pkg.version);
	process.exit(0);
}

if (cmd === "mcp") {
	runScript("bin/computerly-mcp.mjs", rest);
} else if (cmd === "setup") {
	runScript("scripts/setup-helper.mjs", ["--allow-build", ...rest]);
} else if (cmd === "build") {
	runScript("scripts/build-native.mjs", rest);
} else if (cmd === "register-mcp") {
	runScript("scripts/register-mcp.mjs", rest);
} else if (cmd === "status" || cmd === "permissions" || cmd === "restart") {
	registerTsLoader();
	const isAndroidTarget =
		process.platform === "android" ||
		process.env.COMPUTERLY_PLATFORM?.trim().toLowerCase() === "android" ||
		Boolean(process.env.COMPUTERLY_ANDROID_SERIAL?.trim());

	if (isAndroidTarget && cmd === "status") {
		const androidMod = await import(pathToFileURL(path.join(pkgRoot, "src", "platform", "android", "helper.ts")).href);
		const { androidHelper, ANDROID_DEFAULT_HOST, ANDROID_DEFAULT_PORT, ANDROID_DEX_PATH } = androidMod;
		try {
			const diag = await androidHelper.command("diagnostics", {}, { timeoutMs: 10_000 });
			console.log(
				JSON.stringify(
					{
						version: pkg.version,
						platform: "android",
						serviceEndpoint: `${ANDROID_DEFAULT_HOST}:${ANDROID_DEFAULT_PORT}`,
						dexPath: ANDROID_DEX_PATH,
						diagnostics: diag,
					},
					null,
					2,
				),
			);
		} finally {
			androidHelper.dispose();
		}
		process.exit(0);
	}

	const helperMod = await import(pathToFileURL(path.join(pkgRoot, "src", "platform", "macos", "helper.ts")).href);
	const { macosHelper, HELPER_APP_PATH, HELPER_BUNDLE_ID, HELPER_SOCKET_PATH } = helperMod;

	if (process.platform !== "darwin") {
		console.error(`'computerly ${cmd}' currently inspects the macOS helper; current platform is ${process.platform}.`);
		process.exit(1);
	}

	await macosHelper.ensureInstalled();
	if (cmd === "restart") {
		await macosHelper.restart();
	}
	const diag = await macosHelper.ensureProtocol();
	if (cmd === "permissions") {
		await macosHelper.command("registerPermissions", {}, { timeoutMs: 15_000 }).catch(() => undefined);
	}
	const perms = await macosHelper.command("checkPermissions", {}, { timeoutMs: 15_000 });
	console.log(
		JSON.stringify(
			{
				version: pkg.version,
				bundleId: HELPER_BUNDLE_ID,
				helperAppPath: HELPER_APP_PATH,
				socketPath: HELPER_SOCKET_PATH,
				diagnostics: diag,
				permissions: {
					accessibility: Boolean(perms?.accessibility),
					screenRecording: Boolean(perms?.screenRecordingCapturable),
					screenRecordingPreflight: Boolean(perms?.screenRecordingPreflight),
					attribution: perms?.source?.attribution ?? "unknown",
				},
			},
			null,
			2,
		),
	);
} else {
	console.error(`Unknown command: ${cmd}`);
	printHelp();
	process.exit(1);
}
