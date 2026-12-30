#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const macosSourcePaths = ["agent_cursor.swift", "bridge.swift"].map((file) =>
	path.join(rootDir, "native", "macos", file),
);
const windowsCrateDir = path.join(rootDir, "native", "windows", "bridge-rs");
const linuxCrateDir = path.join(rootDir, "native", "linux", "bridge-rs");
const androidNativeDir = path.join(rootDir, "native", "android");
const androidCoreSrcDir = path.join(androidNativeDir, "core", "src");
const linuxTargets = { x64: "x86_64-unknown-linux-gnu", arm64: "aarch64-unknown-linux-gnu" };
const archTriples = {
	arm64: "arm64-apple-macosx",
	x64: "x86_64-apple-macosx",
};
const deploymentTarget = "14.0";
const frameworks = ["ApplicationServices", "AppKit", "ScreenCaptureKit", "Foundation", "SwiftUI"];
const defaultCodeSignIdentifier = "dev.iolmoapp.computerly";
const helperExecutableName = "computerly-bridge";

function getArg(name) {
	const index = process.argv.indexOf(name);
	if (index >= 0 && index + 1 < process.argv.length) {
		return process.argv[index + 1];
	}
	return undefined;
}

function hasArg(name) {
	return process.argv.includes(name);
}

function normalizeArch(arch) {
	if (arch === "universal" || arch === "all") return arch;
	if (arch === "arm64" || arch === "x64") return arch;
	throw new Error(`Unsupported architecture '${arch}'. Supported: arm64, x64, universal, all.`);
}

async function run(command, args) {
	await new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: "inherit" });
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) {
				resolve();
				return;
			}
			reject(new Error(`Command failed (${code}): ${command} ${args.join(" ")}`));
		});
	});
}

function defaultOutputPath(arch) {
	return path.join(rootDir, "prebuilt", "macos", arch, helperExecutableName);
}

function moduleCachePath(arch) {
	return path.join(os.tmpdir(), `computerly-swift-module-cache-${arch}`);
}

function swiftArgsForArch(arch, outputPath) {
	const args = [
		"swiftc",
		"-target",
		`${archTriples[arch]}${deploymentTarget}`,
		"-module-cache-path",
		moduleCachePath(arch),
		"-O",
	];
	for (const framework of frameworks) args.push("-framework", framework);
	args.push(...macosSourcePaths, "-o", outputPath);
	return args;
}

async function signBinary(outputPath) {
	if (hasArg("--no-sign") || process.env.COMPUTERLY_NO_SIGN === "1") {
		return;
	}

	const identity = getArg("--sign-identity") ?? process.env.COMPUTERLY_CODESIGN_IDENTITY ?? "-";
	const identifier = getArg("--sign-identifier") ?? process.env.COMPUTERLY_CODESIGN_IDENTIFIER ?? defaultCodeSignIdentifier;
	const args = ["--force", "-i", identifier];
	if (hasArg("--hardened-runtime")) {
		args.push("--options", "runtime");
	}
	if (hasArg("--timestamp")) {
		args.push("--timestamp");
	} else {
		args.push("--timestamp=none");
	}
	args.push("--sign", identity, outputPath);
	await run("codesign", args);
}

async function buildForArch(arch, outputPath) {
	await fs.mkdir(path.dirname(outputPath), { recursive: true });
	console.log(`Building Computerly native helper for ${arch}...`);
	await run("xcrun", swiftArgsForArch(arch, outputPath));
	await fs.chmod(outputPath, 0o755);
	await signBinary(outputPath);
	console.log(`Built helper at ${outputPath}`);
}

async function buildUniversal(outputPath) {
	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "computerly-build-"));
	const x64Output = path.join(tempDir, `${helperExecutableName}-x64`);
	const arm64Output = path.join(tempDir, `${helperExecutableName}-arm64`);
	await buildForArch("x64", x64Output);
	await buildForArch("arm64", arm64Output);
	await fs.mkdir(path.dirname(outputPath), { recursive: true });
	await run("lipo", ["-create", "-output", outputPath, x64Output, arm64Output]);
	await fs.chmod(outputPath, 0o755);
	await signBinary(outputPath);
	console.log(`Built universal helper at ${outputPath}`);
	await fs.rm(tempDir, { recursive: true, force: true });
}

function windowsBinaryPath(crateDir, target) {
	const releaseDir = target
		? path.join(crateDir, "target", target, "release")
		: path.join(crateDir, "target", "release");
	return path.join(releaseDir, "windows-bridge.exe");
}

async function buildWindowsHelper(prebuiltOutput) {
	const target = getArg("--target");
	if (process.platform !== "win32" && !target?.includes("windows")) {
		throw new Error("Refusing to label a host binary as Windows. Build on Windows or pass an explicit Windows --target triple.");
	}
	const prebuiltDir = prebuiltOutput
		? path.resolve(process.cwd(), prebuiltOutput, "..")
		: path.join(rootDir, "prebuilt", "windows");
	const manifestPath = path.join(windowsCrateDir, "Cargo.toml");

	console.log("Building Windows helper with cargo...");
	const cargoArgs = ["build", "--release", "--manifest-path", manifestPath];
	if (target) cargoArgs.push("--target", target);
	await run("cargo", cargoArgs);

	await fs.mkdir(prebuiltDir, { recursive: true });
	const cargoOutput = windowsBinaryPath(windowsCrateDir, target);
	const prebuiltDest = path.join(prebuiltDir, "windows-bridge.exe");
	await fs.copyFile(cargoOutput, prebuiltDest);
	await fs.chmod(prebuiltDest, 0o755);
	console.log(`Built Windows helper at ${prebuiltDest}`);
}

function linuxBinaryPath(crateDir, target) {
	const targetDir = target ? path.join("target", target) : "target";
	return path.join(crateDir, targetDir, "release", "linux-bridge");
}

function defaultLinuxOutputPath(arch) {
	return path.join(rootDir, "prebuilt", "linux", arch, "linux-bridge");
}

async function buildLinuxForArch(arch, outputPath) {
	const explicitTarget = getArg("--target");
	if (explicitTarget && !explicitTarget.includes("linux")) throw new Error(`Linux builds require a Linux --target triple, got ${explicitTarget}.`);
	const target = explicitTarget ?? (process.platform === "linux" && process.arch === arch ? undefined : linuxTargets[arch]);
	console.log(`Building Linux helper for ${arch} with cargo...`);
	const cargoArgs = ["build", "--release", "--manifest-path", path.join(linuxCrateDir, "Cargo.toml")];
	if (target) cargoArgs.push("--target", target);
	await run("cargo", cargoArgs);
	const cargoOutput = linuxBinaryPath(linuxCrateDir, target);
	await fs.mkdir(path.dirname(outputPath), { recursive: true });
	await fs.copyFile(cargoOutput, outputPath);
	await fs.chmod(outputPath, 0o755);
	console.log(`Built Linux helper at ${outputPath}`);
}

async function buildLinuxHelper() {
	const arch = normalizeArch(getArg("--arch") ?? process.arch);
	if (arch === "universal") throw new Error("Linux does not support --arch universal. Use x64, arm64, or all.");
	const outputArg = getArg("--output");
	if (arch === "all") {
		if (outputArg) throw new Error("--output is not supported with --arch all.");
		for (const nextArch of ["x64", "arm64"]) await buildLinuxForArch(nextArch, defaultLinuxOutputPath(nextArch));
		return;
	}
	await buildLinuxForArch(arch, outputArg ? path.resolve(process.cwd(), outputArg) : defaultLinuxOutputPath(arch));
}

async function pathExists(p) {
	try {
		await fs.access(p);
		return true;
	} catch {
		return false;
	}
}

async function resolveJavaBin(tool) {
	const candidates = [
		process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, "bin", tool),
		path.join(os.homedir(), ".local", "tools", "jdk17", "Contents", "Home", "bin", tool),
		path.join(os.homedir(), ".local", "tools", "jdk21", "Contents", "Home", "bin", tool),
		"/opt/homebrew/opt/openjdk@17/bin/" + tool,
		"/opt/homebrew/opt/openjdk/bin/" + tool,
		"/usr/local/opt/openjdk@17/bin/" + tool,
		"/usr/bin/" + tool,
	].filter(Boolean);
	for (const candidate of candidates) {
		if (await pathExists(candidate)) return candidate;
	}
	return tool;
}

async function resolveAndroidSdk() {
	const candidates = [
		process.env.ANDROID_HOME,
		process.env.ANDROID_SDK_ROOT,
		path.join(os.homedir(), "Library", "Android", "sdk"),
		path.join(os.homedir(), "Android", "Sdk"),
	].filter(Boolean);
	for (const sdk of candidates) {
		if (await pathExists(path.join(sdk, "platforms"))) return sdk;
	}
	throw new Error("Android SDK not found. Set ANDROID_HOME or install platforms + build-tools.");
}

async function latestSubdir(dir) {
	const entries = await fs.readdir(dir, { withFileTypes: true });
	const names = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
	if (names.length === 0) throw new Error(`No entries found in ${dir}`);
	return path.join(dir, names[names.length - 1]);
}

async function collectJavaFiles(dir) {
	const out = [];
	const entries = await fs.readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...(await collectJavaFiles(full)));
		else if (entry.name.endsWith(".java")) out.push(full);
	}
	return out;
}

async function buildAndroidHelper() {
	const sdk = await resolveAndroidSdk();
	const platformDir = await latestSubdir(path.join(sdk, "platforms"));
	const buildToolsDir = await latestSubdir(path.join(sdk, "build-tools"));
	const androidJar = path.join(platformDir, "android.jar");
	const d8 = path.join(buildToolsDir, "d8");
	const javac = await resolveJavaBin("javac");
	const javaHome = path.resolve(path.dirname(javac), "..");
	const childEnv = { ...process.env, JAVA_HOME: javaHome, PATH: `${path.dirname(javac)}:${process.env.PATH ?? ""}` };

	const runWithEnv = (command, args) =>
		new Promise((resolve, reject) => {
			const child = spawn(command, args, { stdio: "inherit", env: childEnv });
			child.on("error", reject);
			child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`Command failed (${code}): ${command} ${args.join(" ")}`))));
		});

	const outDir = path.join(rootDir, "prebuilt", "android");
	await fs.mkdir(outDir, { recursive: true });
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "computerly-android-build-"));
	try {
		// Compile shared core -> prebuilt/android/android-bridge.dex (persistent UiAutomation app_process bridge for USB ADB / Shizuku).
		// On-device Android AccessibilityService is embedded directly inside Paseolly (com.paseolly.app).
		const coreClasses = path.join(tmpDir, "core-classes");
		const coreDexDir = path.join(tmpDir, "core-dex");
		await fs.mkdir(coreClasses, { recursive: true });
		await fs.mkdir(coreDexDir, { recursive: true });
		const coreJava = await collectJavaFiles(androidCoreSrcDir);
		console.log(`Compiling Android core bridge (${coreJava.length} files)...`);
		await runWithEnv(javac, ["--release", "11", "-cp", androidJar, "-d", coreClasses, ...coreJava]);
		const coreClassFiles = await collectFilesByExt(coreClasses, ".class");
		await runWithEnv(d8, ["--min-api", "26", "--lib", androidJar, "--output", coreDexDir, ...coreClassFiles]);
		const dexOut = path.join(outDir, "android-bridge.dex");
		await fs.rm(dexOut, { force: true }).catch(() => undefined);
		await fs.copyFile(path.join(coreDexDir, "classes.dex"), dexOut);
		await fs.chmod(dexOut, 0o644);
		console.log(`Built Android UiAutomation DEX at ${dexOut}`);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
}

async function collectFilesByExt(dir, ext) {
	const out = [];
	const entries = await fs.readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...(await collectFilesByExt(full, ext)));
		else if (entry.name.endsWith(ext)) out.push(full);
	}
	return out;
}

async function main() {
	const explicitPlatform = getArg("--platform");
	if (explicitPlatform === "android" || (!explicitPlatform && process.platform === "android")) {
		await buildAndroidHelper();
		return;
	}
	if (explicitPlatform === "windows" || (!explicitPlatform && process.platform === "win32")) {
		await buildWindowsHelper(getArg("--output"));
		return;
	}
	if (explicitPlatform === "linux" || (!explicitPlatform && process.platform === "linux")) {
		await buildLinuxHelper();
		return;
	}
	if (explicitPlatform !== "darwin" && process.platform !== "darwin") {
		console.log(`Skipping native build: unsupported platform "${process.platform}".`);
		return;
	}

	const arch = normalizeArch(getArg("--arch") ?? process.arch);
	const outputArg = getArg("--output");

	if (arch === "all") {
		if (outputArg) throw new Error("--output is not supported with --arch all.");
		for (const nextArch of ["x64", "arm64"]) {
			await buildForArch(nextArch, defaultOutputPath(nextArch));
		}
		return;
	}

	const outputPath = outputArg ? path.resolve(process.cwd(), outputArg) : defaultOutputPath(arch);
	if (arch === "universal") {
		await buildUniversal(outputPath);
		return;
	}
	await buildForArch(arch, outputPath);
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
