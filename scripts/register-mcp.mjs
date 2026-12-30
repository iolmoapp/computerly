#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PKG_ROOT = path.resolve(__dirname, "..");

function ensureDir(dirPath) {
	fs.mkdirSync(dirPath, { recursive: true });
}

function readJsonOrEmpty(filePath) {
	if (!fs.existsSync(filePath)) return {};
	try {
		const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

function writeJsonAtomic(filePath, data) {
	ensureDir(path.dirname(filePath));
	const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
	fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	fs.renameSync(tmp, filePath);
}

function tomlEscape(value) {
	return JSON.stringify(String(value));
}

function upsertCodexToml(filePath, command, args) {
	const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
	const block = [
		"[mcp_servers.computerly]",
		`command = ${tomlEscape(command)}`,
		`args = [${args.map(tomlEscape).join(", ")}]`,
		"startup_timeout_sec = 30",
		"tool_timeout_sec = 75",
	].join("\n");

	const sectionRe = /\[mcp_servers\.computerly\][\s\S]*?(?=\n\[|\s*$)/;
	const updated = sectionRe.test(existing)
		? existing.replace(sectionRe, block)
		: `${existing.trimEnd()}${existing.trim().length > 0 ? "\n\n" : ""}${block}\n`;
	ensureDir(path.dirname(filePath));
	fs.writeFileSync(filePath, updated, "utf8");
}

export function registerComputerlyMcp(options = {}) {
	const homeDir = options.homeDir ?? os.homedir();
	const pkgRoot = path.resolve(options.pkgRoot ?? DEFAULT_PKG_ROOT);
	const nodeBin = options.nodeBin ?? process.execPath;
	const includeAll = options.all ?? false;
	const mcpEntry = path.join(pkgRoot, "bin", "computerly-mcp.mjs");
	const cliEntry = path.join(pkgRoot, "bin", "computerly.mjs");
	const args = ["--no-warnings", mcpEntry];
	const isAndroid = (options.platform ?? process.platform) === "android";
	const description = isAndroid
		? "Computerly — native Android AccessibilityService & CDP UI automation (find_roots, observe_ui, search_ui, expand_ui, inspect_ui, act_ui, read_text, wait_for)"
		: "Computerly — native desktop, Android & managed CDP browser UI automation";

	const updated = [];

	// 1. Shared Paseo / agent-mcps config (~/.agents/mcps/mcp.json) — always register
	const sharedPath = path.join(homeDir, ".agents", "mcps", "mcp.json");
	const sharedDoc = readJsonOrEmpty(sharedPath);
	sharedDoc.$schema ??= "https://pi.dev/schemas/mcp.schema.json";
	sharedDoc.mcpServers = {
		...(sharedDoc.mcpServers && typeof sharedDoc.mcpServers === "object" ? sharedDoc.mcpServers : {}),
		computerly: {
			command: nodeBin,
			args,
			exposure: "direct",
			timeout: 75,
			description,
		},
	};
	writeJsonAtomic(sharedPath, sharedDoc);
	updated.push(sharedPath);

	// 2. Pi (~/.pi/agent/mcp.json)
	const piDir = path.join(homeDir, ".pi", "agent");
	if (includeAll || fs.existsSync(path.join(homeDir, ".pi"))) {
		const piPath = path.join(piDir, "mcp.json");
		const piDoc = readJsonOrEmpty(piPath);
		piDoc.mcpServers = {
			...(piDoc.mcpServers && typeof piDoc.mcpServers === "object" ? piDoc.mcpServers : {}),
			computerly: {
				command: nodeBin,
				args,
				exposure: "direct",
				timeout: 75,
				description,
			},
		};
		writeJsonAtomic(piPath, piDoc);
		updated.push(piPath);
	}

	// 3. Claude Code (~/.claude.json)
	const claudePath = path.join(homeDir, ".claude.json");
	if (includeAll || fs.existsSync(claudePath) || fs.existsSync(path.join(homeDir, ".claude"))) {
		const claudeDoc = readJsonOrEmpty(claudePath);
		claudeDoc.mcpServers = {
			...(claudeDoc.mcpServers && typeof claudeDoc.mcpServers === "object" ? claudeDoc.mcpServers : {}),
			computerly: {
				type: "stdio",
				command: nodeBin,
				args,
			},
		};
		writeJsonAtomic(claudePath, claudeDoc);
		updated.push(claudePath);
	}

	// 4. Codex (~/.codex/config.toml)
	const codexPath = path.join(homeDir, ".codex", "config.toml");
	if (includeAll || fs.existsSync(path.join(homeDir, ".codex"))) {
		upsertCodexToml(codexPath, nodeBin, args);
		updated.push(codexPath);
	}

	// 5. OpenCode (~/.config/opencode/opencode.json)
	const xdgConfig = options.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? path.join(homeDir, ".config");
	const opencodeDir = path.join(xdgConfig, "opencode");
	const opencodePath = path.join(opencodeDir, "opencode.json");
	if (includeAll || fs.existsSync(opencodeDir)) {
		const ocDoc = readJsonOrEmpty(opencodePath);
		const mcpObj = ocDoc.mcp && typeof ocDoc.mcp === "object" ? { ...ocDoc.mcp } : {};
		if (mcpObj.servers && typeof mcpObj.servers === "object") {
			mcpObj.servers = {
				...mcpObj.servers,
				computerly: {
					type: "local",
					command: [nodeBin, ...args],
					timeout: 75_000,
				},
			};
		} else {
			mcpObj.computerly = {
				type: "local",
				command: [nodeBin, ...args],
				enabled: true,
				timeout: 75_000,
			};
		}
		ocDoc.mcp = mcpObj;
		writeJsonAtomic(opencodePath, ocDoc);
		updated.push(opencodePath);
	}

	// 6. Gemini / Antigravity / Gem CLI configs
	const geminiDir = path.join(homeDir, ".gemini");
	if (includeAll || fs.existsSync(geminiDir)) {
		const geminiConfigPath = path.join(geminiDir, "config", "mcp_config.json");
		const geminiConfigDoc = readJsonOrEmpty(geminiConfigPath);
		geminiConfigDoc.mcpServers = {
			...(geminiConfigDoc.mcpServers && typeof geminiConfigDoc.mcpServers === "object" ? geminiConfigDoc.mcpServers : {}),
			computerly: {
				command: nodeBin,
				args,
				timeout: 75_000,
			},
		};
		writeJsonAtomic(geminiConfigPath, geminiConfigDoc);
		updated.push(geminiConfigPath);

		const geminiPath = path.join(geminiDir, "settings.json");
		const geminiDoc = readJsonOrEmpty(geminiPath);
		geminiDoc.mcpServers = {
			...(geminiDoc.mcpServers && typeof geminiDoc.mcpServers === "object" ? geminiDoc.mcpServers : {}),
			computerly: {
				command: nodeBin,
				args,
				timeout: 75_000,
			},
		};
		writeJsonAtomic(geminiPath, geminiDoc);
		updated.push(geminiPath);
	}

	const gemDir = path.join(homeDir, ".gem");
	if (includeAll || fs.existsSync(gemDir)) {
		const gemPath = path.join(gemDir, "mcp.json");
		const gemDoc = readJsonOrEmpty(gemPath);
		gemDoc.mcpServers = {
			...(gemDoc.mcpServers && typeof gemDoc.mcpServers === "object" ? gemDoc.mcpServers : {}),
			computerly: {
				command: nodeBin,
				args,
				timeout: 75,
				description,
			},
		};
		writeJsonAtomic(gemPath, gemDoc);
		updated.push(gemPath);
	}

	const paseoHome = options.paseoHome ?? process.env.PASEO_HOME?.trim();
	if (paseoHome) {
		const agMcpPath = path.join(paseoHome, "plugin-data", "antigravitly", "mcp.json");
		const agDoc = readJsonOrEmpty(agMcpPath);
		agDoc.mcpServers = {
			...(agDoc.mcpServers && typeof agDoc.mcpServers === "object" ? agDoc.mcpServers : {}),
			computerly: {
				command: nodeBin,
				args,
				exposure: "direct",
				timeout: 75,
				description,
			},
		};
		writeJsonAtomic(agMcpPath, agDoc);
		updated.push(agMcpPath);
	}

	// 7. Symlink ~/.local/bin/computerly
	const localBinDir = path.join(homeDir, ".local", "bin");
	const binLink = path.join(localBinDir, "computerly");
	try {
		ensureDir(localBinDir);
		if (fs.existsSync(binLink) || fs.lstatSync(binLink, { throwIfNoEntry: false })) {
			fs.unlinkSync(binLink);
		}
		fs.symlinkSync(cliEntry, binLink);
		updated.push(binLink);
	} catch {
		// Symlink creation is best-effort on restricted filesystems.
	}

	return { updated, nodeBin, mcpEntry, platform: options.platform ?? process.platform };
}

const isMain = process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
	const cliArgs = new Set(process.argv.slice(2));
	const result = registerComputerlyMcp({ all: cliArgs.has("--all") });
	console.log(JSON.stringify(result, null, 2));
}
