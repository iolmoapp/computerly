import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveMacosHelperAppPath } from "../src/platform/macos/helper-path.mjs";
import { parseCodeSigningIdentities } from "../scripts/setup-helper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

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
