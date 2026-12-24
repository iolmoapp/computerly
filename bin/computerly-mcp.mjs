#!/usr/bin/env node
// Computerly — standalone universal stdio MCP server for desktop & managed browser automation.
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");

module.registerHooks({
	load(url, context, nextLoad) {
		if (url.startsWith("file://") && url.endsWith(".ts")) {
			const filePath = fileURLToPath(url);
			const source = fs.readFileSync(filePath, "utf8");
			const transformed = module.stripTypeScriptTypes(source, {
				mode: "transform",
				sourceUrl: filePath,
			});
			return { format: "module", source: transformed, shortCircuit: true };
		}
		return nextLoad(url, context);
	},
});

const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
const SERVER_VERSION = typeof pkgJson.version === "string" ? pkgJson.version : "1.0.0";

const bridge = await import(pathToFileURL(path.join(pkgRoot, "src", "bridge.ts")).href);
const configMod = await import(pathToFileURL(path.join(pkgRoot, "src", "config.ts")).href);

const stateIdProp = {
	type: "string",
	description: "Required state id owning every @e ref used by this operation",
};

const mouseButtonProp = {
	type: "string",
	enum: ["left", "right", "middle"],
};

const conditionProps = {
	ref: { type: "string", maxLength: 128, description: "Specific @e ref to test" },
	scopeRef: { type: "string", maxLength: 128, description: "Restrict matching to this @e subtree" },
	text: { type: "string", maxLength: 512, description: "Text that must match" },
	role: { type: "string", maxLength: 128, description: "Exact normalized role" },
	value: { type: "string", description: "Exact normalized value; normally pair with ref" },
	until: {
		type: "string",
		enum: ["present", "absent"],
		description: "Desired condition, default present",
	},
	timeoutMs: {
		type: "number",
		minimum: 100,
		maximum: 60000,
		description: "Maximum wait, default 10000ms",
	},
};

const uiActionSchema = {
	anyOf: [
		{
			type: "object",
			properties: {
				action: { const: "press" },
				ref: { type: "string", description: "Actionable outline ref" },
			},
			required: ["action", "ref"],
			additionalProperties: false,
		},
		{
			type: "object",
			properties: {
				action: { const: "click" },
				ref: { type: "string" },
				button: mouseButtonProp,
				clickCount: { type: "number", minimum: 1, maximum: 3 },
			},
			required: ["action", "ref"],
			additionalProperties: false,
		},
		{
			type: "object",
			properties: {
				action: { const: "click" },
				x: { type: "number" },
				y: { type: "number" },
				button: mouseButtonProp,
				clickCount: { type: "number", minimum: 1, maximum: 3 },
			},
			required: ["action", "x", "y"],
			additionalProperties: false,
		},
		{
			type: "object",
			properties: {
				action: { const: "setText" },
				ref: { type: "string", description: "Editable outline ref" },
				text: { type: "string" },
			},
			required: ["action", "ref", "text"],
			additionalProperties: false,
		},
		{
			type: "object",
			properties: {
				action: { const: "typeText" },
				ref: {
					type: "string",
					description: "Omit after a click to type into the focus established by that click",
				},
				text: { type: "string" },
			},
			required: ["action", "text"],
			additionalProperties: false,
		},
		{
			type: "object",
			properties: {
				action: { const: "keypress" },
				ref: { type: "string", description: "Omit to send keys to the focused control" },
				keys: { type: "array", items: { type: "string" }, minItems: 1 },
			},
			required: ["action", "keys"],
			additionalProperties: false,
		},
		{
			type: "object",
			properties: {
				action: { const: "scroll" },
				ref: { type: "string" },
				scrollX: { type: "number" },
				scrollY: { type: "number" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		{
			type: "object",
			properties: {
				action: { const: "drag" },
				path: {
					type: "array",
					minItems: 2,
					items: {
						type: "object",
						properties: { x: { type: "number" }, y: { type: "number" } },
						required: ["x", "y"],
					},
				},
			},
			required: ["action", "path"],
			additionalProperties: false,
		},
		{
			type: "object",
			properties: {
				action: { const: "moveMouse" },
				x: { type: "number" },
				y: { type: "number" },
			},
			required: ["action", "x", "y"],
			additionalProperties: false,
		},
	],
};

const TOOLS = [
	{
		name: "find_roots",
		description:
			"Find a bounded, ranked set of controllable UI roots with refs, geometry, and focus state. Find a target root before observe_ui when needed.",
		inputSchema: {
			type: "object",
			properties: {
				text: { type: "string", maxLength: 256, description: "Ranked app or title text" },
				app: { type: "string", maxLength: 256, description: "Exact normalized app name" },
				bundleId: { type: "string", description: "Exact bundle id" },
				pid: { type: "number", description: "Exact process id" },
				kind: {
					type: "string",
					enum: ["window", "menu", "sheet", "popover", "dialog", "browser_page"],
					description: "Exact root kind",
				},
			},
		},
		annotations: { readOnlyHint: true },
		execute: bridge.executeFind,
	},
	{
		name: "observe_ui",
		description:
			"Capture the current/frontmost root or one exact @r root and return a bounded UI outline. Use mode=semantic to skip OCR and images, visual to force them, and fused for automatic selection. Use @e outline refs from observe_ui/search_ui for act_ui.",
		inputSchema: {
			type: "object",
			properties: {
				root: { type: "string", description: "Exact @r ref issued by find_roots" },
				mode: {
					type: "string",
					enum: ["semantic", "visual", "fused"],
					description: "Observation mode, default fused",
				},
			},
		},
		annotations: { readOnlyHint: true },
		execute: bridge.executeObserve,
	},
	{
		name: "search_ui",
		description:
			"Return a bounded, deterministically ranked search of the cached outline. At least one predicate is required. Find targets not shown in the compact observe_ui output; refine broad searches instead of paging matches.",
		inputSchema: {
			type: "object",
			properties: {
				text: { type: "string", maxLength: 256, description: "Human-readable text or label" },
				role: { type: "string", maxLength: 128, description: "Exact normalized role, e.g. button" },
				capability: {
					type: "string",
					maxLength: 128,
					description: "Exact capability, e.g. press",
				},
				stateId: stateIdProp,
			},
			required: ["stateId"],
		},
		annotations: { readOnlyHint: true },
		execute: bridge.executeSearchUi,
	},
	{
		name: "expand_ui",
		description:
			"Unfold bounded local outline context for one @e ref instead of dumping unrelated UI.",
		inputSchema: {
			type: "object",
			properties: {
				ref: { type: "string" },
				depth: { type: "number", minimum: 1, maximum: 8, description: "Subtree depth, default 3" },
				stateId: stateIdProp,
			},
			required: ["ref", "stateId"],
		},
		annotations: { readOnlyHint: true },
		execute: bridge.executeExpandUi,
	},
	{
		name: "inspect_ui",
		description:
			"Inspect one exact outline ref with fields, geometry, capabilities, and annotations.",
		inputSchema: {
			type: "object",
			properties: {
				ref: { type: "string" },
				stateId: stateIdProp,
			},
			required: ["ref", "stateId"],
		},
		annotations: { readOnlyHint: true },
		execute: bridge.executeInspectUi,
	},
	{
		name: "act_ui",
		description:
			"Perform one or more precisely targeted checked actions and return the successor state. Pass dependent click/type steps together and use expect for observable completion. After clicking an editable region, omit ref from typeText/keypress so input follows the established focus.",
		inputSchema: {
			type: "object",
			properties: {
				stateId: stateIdProp,
				expect: { type: "object", properties: conditionProps },
				actions: {
					type: "array",
					items: uiActionSchema,
					minItems: 1,
					maxItems: 20,
				},
			},
			required: ["stateId", "actions"],
		},
		execute: bridge.executeAct,
	},
	{
		name: "read_text",
		description:
			"Read a fixed-size page from an @e UI ref or immutable @o truncated-output ref. Use @e with its stateId; @o continuation refs do not need stateId.",
		inputSchema: {
			type: "object",
			properties: {
				ref: { type: "string" },
				offset: { type: "number", minimum: 0 },
				stateId: stateIdProp,
			},
			required: ["ref"],
		},
		annotations: { readOnlyHint: true },
		execute: bridge.executeReadText,
	},
	{
		name: "wait_for",
		description:
			"Wait for one scoped UI condition and return the successor state. Use after asynchronous UI changes instead of polling observe_ui.",
		inputSchema: {
			type: "object",
			properties: {
				...conditionProps,
				stateId: stateIdProp,
			},
			required: ["stateId"],
		},
		annotations: { readOnlyHint: true },
		execute: bridge.executeWaitFor,
	},
	{
		name: "launch_browser",
		description:
			"Launch the managed CDP browser and return an observed browser-page state. Prefer curl when the page is directly fetchable.",
		inputSchema: {
			type: "object",
			properties: {
				url: { type: "string", maxLength: 8192 },
			},
		},
		execute: bridge.executeLaunchBrowser,
	},
	{
		name: "navigate_browser",
		description:
			"Navigate an observed CDP browser-page state to an HTTP(S) URL. Native browser windows use act_ui; this tool is CDP-only.",
		inputSchema: {
			type: "object",
			properties: {
				url: { type: "string", maxLength: 8192 },
				stateId: stateIdProp,
			},
			required: ["url", "stateId"],
		},
		execute: bridge.executeNavigateBrowser,
	},
	{
		name: "evaluate_browser",
		description:
			"Evaluate targeted JavaScript in a CDP browser-page state; returned output is strictly bounded. Prefer observe/search/read; return selected fields, aggregates, or bounded slices.",
		inputSchema: {
			type: "object",
			properties: {
				stateId: stateIdProp,
				expression: { type: "string", maxLength: 65536 },
			},
			required: ["stateId", "expression"],
		},
		execute: bridge.executeEvaluateBrowser,
	},
];

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
const PROTOCOL_VERSION = "2024-11-05";
const syntheticCtx = { cwd: process.cwd(), hasUI: false };

try {
	configMod.loadComputerUseConfig(syntheticCtx.cwd);
} catch {
	// Default config applies if user config is absent or unreadable.
}

function send(msg) {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
	if (id === undefined) return;
	send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
	if (id === undefined) return;
	send({ jsonrpc: "2.0", id, error: { code, message } });
}

function normalizeMcpContent(rawContent) {
	if (!Array.isArray(rawContent)) return [{ type: "text", text: "" }];
	const out = [];
	for (const item of rawContent) {
		if (!item || typeof item !== "object") continue;
		if (item.type === "text") {
			out.push({ type: "text", text: typeof item.text === "string" ? item.text : String(item.text ?? "") });
		} else if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
			out.push({ type: "image", data: item.data, mimeType: item.mimeType });
		}
	}
	return out.length > 0 ? out : [{ type: "text", text: "" }];
}

const activeControllers = new Map();
let inFlight = 0;
let stdinClosed = false;
let shuttingDown = false;

async function shutdown(code = 0) {
	if (shuttingDown) return;
	shuttingDown = true;
	for (const controller of activeControllers.values()) {
		controller.abort();
	}
	activeControllers.clear();
	try {
		await bridge.shutdownComputerUseSession();
	} catch {
		// Ignore cleanup errors on exit.
	}
	process.stdout.end(() => process.exit(code));
}

function maybeExit() {
	if (stdinClosed && inFlight === 0 && !shuttingDown) {
		void shutdown(0);
	}
}

async function handleMessage(msg) {
	const { id, method, params } = msg ?? {};

	if (method === "notifications/initialized") {
		return;
	}

	if (method === "notifications/cancelled") {
		const reqId = params?.requestId;
		if (reqId !== undefined) {
			activeControllers.get(reqId)?.abort();
		}
		return;
	}

	if (method === "initialize") {
		const clientVersion =
			typeof params?.protocolVersion === "string" && params.protocolVersion
				? params.protocolVersion
				: PROTOCOL_VERSION;
		sendResult(id, {
			protocolVersion: clientVersion,
			capabilities: { tools: {} },
			serverInfo: { name: "computerly", version: SERVER_VERSION },
		});
		return;
	}

	if (method === "ping") {
		sendResult(id, {});
		return;
	}

	if (method === "tools/list") {
		sendResult(id, {
			tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({
				name,
				description,
				inputSchema,
				...(annotations ? { annotations } : {}),
			})),
		});
		return;
	}

	if (method === "tools/call") {
		const name = typeof params?.name === "string" ? params.name : "";
		const tool = TOOL_BY_NAME.get(name);
		if (!tool) {
			sendError(id, -32602, `Unknown tool: ${name}`);
			return;
		}
		const args =
			params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
				? params.arguments
				: {};
		const controller = new AbortController();
		if (id !== undefined) activeControllers.set(id, controller);
		try {
			const res = await tool.execute(
				String(id ?? Date.now()),
				args,
				controller.signal,
				undefined,
				syntheticCtx,
			);
			sendResult(id, {
				content: normalizeMcpContent(res?.content),
				isError: false,
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			sendResult(id, {
				content: [{ type: "text", text: message }],
				isError: true,
			});
		} finally {
			if (id !== undefined) activeControllers.delete(id);
		}
		return;
	}

	if (id !== undefined) {
		sendError(id, -32601, `Method not found: ${method}`);
	}
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let msg;
	try {
		msg = JSON.parse(trimmed);
	} catch {
		return;
	}
	inFlight += 1;
	void handleMessage(msg)
		.catch((err) => {
			if (msg?.id !== undefined) {
				sendError(msg.id, -32603, err instanceof Error ? err.message : String(err));
			}
		})
		.finally(() => {
			inFlight -= 1;
			maybeExit();
		});
});

rl.on("close", () => {
	stdinClosed = true;
	maybeExit();
});

process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));
