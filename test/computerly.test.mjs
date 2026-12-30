import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveMacosHelperAppPath } from "../src/platform/macos/helper-path.mjs";
import { parseCodeSigningIdentities } from "../scripts/setup-helper.mjs";
import { registerComputerlyMcp } from "../scripts/register-mcp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

test("registerComputerlyMcp writes valid provider MCP configs for Android/Paseolly", async () => {
	const fs = await import("node:fs");
	const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "computerly-mcp-reg-"));
	try {
		const tmpPaseoHome = path.join(tmpHome, ".paseo");
		const res = registerComputerlyMcp({
			homeDir: tmpHome,
			xdgConfigHome: path.join(tmpHome, ".config"),
			paseoHome: tmpPaseoHome,
			pkgRoot: "/data/user/0/com.paseolly.app/files/paseo-user-home/.local/share/computerly",
			nodeBin: "/data/user/0/com.paseolly.app/files/paseo-daemon/bin/node",
			platform: "android",
			all: true,
		});
		assert.equal(res.platform, "android");
		const shared = JSON.parse(fs.readFileSync(path.join(tmpHome, ".agents", "mcps", "mcp.json"), "utf8"));
		assert.equal(shared.mcpServers.computerly.command, "/data/user/0/com.paseolly.app/files/paseo-daemon/bin/node");
		assert.deepEqual(shared.mcpServers.computerly.args, [
			"--no-warnings",
			"/data/user/0/com.paseolly.app/files/paseo-user-home/.local/share/computerly/bin/computerly-mcp.mjs",
		]);
		const claude = JSON.parse(fs.readFileSync(path.join(tmpHome, ".claude.json"), "utf8"));
		assert.equal(claude.mcpServers.computerly.type, "stdio");
		const codex = fs.readFileSync(path.join(tmpHome, ".codex", "config.toml"), "utf8");
		assert.match(codex, /\[mcp_servers\.computerly\]/);
		const opencode = JSON.parse(fs.readFileSync(path.join(tmpHome, ".config", "opencode", "opencode.json"), "utf8"));
		assert.equal(opencode.mcp.computerly.type, "local");
		const gemini = JSON.parse(fs.readFileSync(path.join(tmpHome, ".gemini", "settings.json"), "utf8"));
		assert.equal(gemini.mcpServers.computerly.command, "/data/user/0/com.paseolly.app/files/paseo-daemon/bin/node");
		const agy = JSON.parse(fs.readFileSync(path.join(tmpHome, ".gemini", "config", "mcp_config.json"), "utf8"));
		assert.equal(agy.mcpServers.computerly.command, "/data/user/0/com.paseolly.app/files/paseo-daemon/bin/node");
		const gem = JSON.parse(fs.readFileSync(path.join(tmpHome, ".gem", "mcp.json"), "utf8"));
		assert.equal(gem.mcpServers.computerly.command, "/data/user/0/com.paseolly.app/files/paseo-daemon/bin/node");
		const agPlugin = JSON.parse(fs.readFileSync(path.join(tmpPaseoHome, "plugin-data", "antigravitly", "mcp.json"), "utf8"));
		assert.equal(agPlugin.mcpServers.computerly.command, "/data/user/0/com.paseolly.app/files/paseo-daemon/bin/node");
	} finally {
		fs.rmSync(tmpHome, { recursive: true, force: true });
	}
});

test("CDP AX snapshot skips ignored wrapper nodes while promoting children", async () => {
	const { cdpSnapshotOutline } = await import("../src/cdp.ts");
	const nodes = [
		{ nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Test Page" }, childIds: ["2"] },
		{ nodeId: "2", parentId: "1", ignored: true, role: { value: "generic" }, childIds: ["3", "4"] },
		{ nodeId: "3", parentId: "2", ignored: true, role: { value: "none" }, childIds: ["5"] },
		{ nodeId: "4", parentId: "2", ignored: false, role: { value: "button" }, name: { value: "Save" }, backendDOMNodeId: 42, childIds: [] },
		{ nodeId: "5", parentId: "3", ignored: false, role: { value: "textbox" }, name: { value: "Email" }, backendDOMNodeId: 43, childIds: [] },
	];
	const { targets, outline } = cdpSnapshotOutline("snap-1", nodes);
	assert.equal(targets.length, 2);
	assert.deepEqual(
		targets.map((t) => ({ role: t.role, name: t.name, backendNodeId: t.backendNodeId })),
		[
			{ role: "textbox", name: "Email", backendNodeId: 43 },
			{ role: "button", name: "Save", backendNodeId: 42 },
		],
	);
	assert.equal(outline.root.children.length, 2);
	assert.deepEqual(
		outline.root.children.map((c) => c.title),
		["Email", "Save"],
	);
});

test("platformBackendForRuntime selects android backend on android runtime or override", async () => {
	const { platformBackendForRuntime } = await import("../src/platform/index.ts");
	const prevPlatform = process.env.COMPUTERLY_PLATFORM;
	const prevSerial = process.env.COMPUTERLY_ANDROID_SERIAL;
	try {
		delete process.env.COMPUTERLY_PLATFORM;
		delete process.env.COMPUTERLY_ANDROID_SERIAL;
		const androidNative = platformBackendForRuntime("android");
		assert.equal(androidNative.name, "android");
		assert.equal(androidNative.isBrowserApp("Chrome", "com.android.chrome"), true);
		assert.equal(androidNative.isChromeFamilyApp("Chrome", "com.android.chrome"), true);
		assert.equal(androidNative.isBrowserApp("Firefox", "org.mozilla.firefox"), true);
		assert.equal(androidNative.isChromeFamilyApp("Firefox", "org.mozilla.firefox"), false);
		assert.equal(androidNative.isBrowserApp("Settings", "com.android.settings"), false);

		process.env.COMPUTERLY_PLATFORM = "android";
		assert.equal(platformBackendForRuntime("darwin").name, "android");
	} finally {
		if (prevPlatform === undefined) delete process.env.COMPUTERLY_PLATFORM;
		else process.env.COMPUTERLY_PLATFORM = prevPlatform;
		if (prevSerial === undefined) delete process.env.COMPUTERLY_ANDROID_SERIAL;
		else process.env.COMPUTERLY_ANDROID_SERIAL = prevSerial;
	}
});

test("resolveMacosHelperAppPath defaults to ~/Applications/Computerly.app", () => {
	const resolved = resolveMacosHelperAppPath({
		env: {},
		homeDir: "/Users/alice",
		fileExists: () => false,
		directoryIsWritable: () => false,
	});
	assert.equal(resolved, path.join("/Users/alice", "Applications", "Computerly.app"));
});

test("resolveMacosHelperAppPath honors COMPUTERLY_HELPER_APP_PATH", () => {
	const resolved = resolveMacosHelperAppPath({
		env: { COMPUTERLY_HELPER_APP_PATH: "/tmp/CustomComputerly.app" },
		homeDir: "/Users/alice",
	});
	assert.equal(resolved, path.resolve("/tmp/CustomComputerly.app"));
});

test("parseCodeSigningIdentities matches Computerly local signing identity", () => {
	const sample = [
		'  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Other Identity"',
		'  2) 0123456789ABCDEF0123456789ABCDEF01234567 "Computerly Local Signing (dev.iolmoapp.computerly)" (CSSMERR_TP_NOT_TRUSTED)',
	].join("\n");
	assert.deepEqual(parseCodeSigningIdentities(sample), ["0123456789ABCDEF0123456789ABCDEF01234567"]);
});

test("MCP stdio server responds to initialize and tools/list with 11 tools", async () => {
	const child = spawn(process.execPath, ["--no-warnings", path.join(rootDir, "bin", "computerly-mcp.mjs")], {
		stdio: ["pipe", "pipe", "pipe"],
	});

	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});

	child.stdin.write(
		`${JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
		})}\n`,
	);
	child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
	child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
	child.stdin.end();

	const code = await new Promise((resolve, reject) => {
		child.on("error", reject);
		child.on("close", resolve);
	});

	assert.equal(code, 0, `unexpected exit ${code}: ${stderr}`);
	const messages = stdout
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));

	const initResp = messages.find((m) => m.id === 1);
	assert.equal(initResp?.result?.serverInfo?.name, "computerly");

	const listResp = messages.find((m) => m.id === 2);
	const names = (listResp?.result?.tools ?? []).map((t) => t.name);
	assert.equal(names.length, 11);
	assert.deepEqual(names, [
		"find_roots",
		"observe_ui",
		"search_ui",
		"expand_ui",
		"inspect_ui",
		"act_ui",
		"read_text",
		"wait_for",
		"launch_browser",
		"navigate_browser",
		"evaluate_browser",
	]);
});
