import { parseLookResponse, type LookResponse } from "../../outline.ts";
import { assertPlatformArchitecture } from "../architecture.ts";
import { toBoolean, toFiniteNumber, toOptionalString } from "../coerce.ts";
import type {
	ComputerUsePlatformBackend,
	FramePoints,
	HelperActResult,
	PlatformActRequest,
	PlatformApp,
	PlatformFocusWindowResult,
	PlatformFrontmostResult,
	PlatformObserveRequest,
	PlatformReadTextRequest,
	PlatformReadTextResponse,
	PlatformReadyState,
	PlatformRoot,
	PlatformRootKind,
	PlatformRootQuery,
	PlatformTarget,
	PlatformWaitForRequest,
	PlatformWaitForResponse,
} from "../types.ts";
import { ANDROID_HELPER_PROTOCOL_VERSION, androidHelper } from "./helper.ts";

const CHROMIUM_ANDROID_PACKAGES = new Set([
	"com.android.chrome",
	"com.chrome.beta",
	"com.chrome.dev",
	"com.chrome.canary",
	"com.brave.browser",
	"com.microsoft.emmx",
	"com.vivaldi.browser",
	"com.opera.browser",
	"com.kiwibrowser.browser",
	"com.sec.android.app.sbrowser",
	"org.cromite.cromite",
]);

const OTHER_ANDROID_BROWSERS = new Set([
	"org.mozilla.firefox",
	"org.mozilla.fenix",
	"org.mozilla.focus",
	"com.duckduckgo.mobile.android",
	"com.mi.globalbrowser",
]);

function classifyAndroidBrowser(appName: string, bundleId?: string): false | "chromium" | "other" {
	const pkg = (bundleId ?? "").trim().toLowerCase();
	if (CHROMIUM_ANDROID_PACKAGES.has(pkg)) return "chromium";
	if (OTHER_ANDROID_BROWSERS.has(pkg)) return "other";
	const name = appName.trim().toLowerCase();
	if (["chrome", "brave", "edge", "vivaldi", "opera", "kiwi", "chromium", "samsung internet"].some((b) => name.includes(b))) {
		return "chromium";
	}
	if (["firefox", "duckduckgo", "mi browser"].some((b) => name.includes(b))) {
		return "other";
	}
	return false;
}

function parseFramePoints(raw: unknown): FramePoints {
	const frame = (raw as any)?.framePoints ?? (raw as any)?.bounds ?? {};
	return {
		x: toFiniteNumber(frame.x, 0),
		y: toFiniteNumber(frame.y, 0),
		w: Math.max(1, toFiniteNumber(frame.w ?? frame.width, 1)),
		h: Math.max(1, toFiniteNumber(frame.h ?? frame.height, 1)),
	};
}

function parseRootKind(raw: unknown): PlatformRootKind {
	return raw === "menu" || raw === "sheet" || raw === "dialog" || raw === "popover" || raw === "window" ? raw : "window";
}

function parseRoots(result: unknown): PlatformRoot[] {
	const roots = Array.isArray(result) ? result : (result as any)?.roots;
	if (!Array.isArray(roots)) return [];
	return roots.map((raw: any, index): PlatformRoot => ({
		kind: parseRootKind(raw?.kind),
		rootRef: toOptionalString(raw?.rootRef ?? raw?.windowRef ?? raw?.ref),
		windowRef: toOptionalString(raw?.windowRef ?? raw?.rootRef ?? raw?.ref),
		windowId: Number.isFinite(raw?.windowId) ? Math.trunc(raw.windowId) : undefined,
		pid: Number.isFinite(raw?.pid) ? Math.trunc(raw.pid) : undefined,
		appName: toOptionalString(raw?.appName ?? raw?.processName),
		bundleId: toOptionalString(raw?.bundleId),
		title: toOptionalString(raw?.title) ?? "",
		role: toOptionalString(raw?.role),
		subrole: toOptionalString(raw?.subrole),
		zOrder: Math.trunc(toFiniteNumber(raw?.zOrder, index)),
		framePoints: parseFramePoints(raw),
		scaleFactor: Math.max(1, toFiniteNumber(raw?.scaleFactor, 1)),
		isOnscreen: raw?.isOnscreen === undefined ? true : toBoolean(raw.isOnscreen),
		isFocused: toBoolean(raw?.isFocused),
		isMinimized: toBoolean(raw?.isMinimized),
		isMain: toBoolean(raw?.isMain ?? raw?.isFocused),
		isModal: toBoolean(raw?.isModal),
		metadata: raw?.metadata,
	}));
}

function parseApps(result: unknown): PlatformApp[] {
	const apps = Array.isArray(result) ? result : (result as any)?.apps;
	if (!Array.isArray(apps)) return [];
	return apps
		.map((raw: any): PlatformApp | undefined => {
			const pid = Math.trunc(toFiniteNumber(raw?.pid, NaN));
			if (!Number.isFinite(pid) || pid <= 0) return undefined;
			return {
				appName: toOptionalString(raw?.appName) ?? "Android",
				bundleId: toOptionalString(raw?.bundleId),
				pid,
				isFrontmost: toBoolean(raw?.isFrontmost),
			};
		})
		.filter((item): item is PlatformApp => Boolean(item));
}

function helperAction(request: PlatformActRequest): Record<string, unknown> {
	if (!("focus" in request.target)) return { ...request };
	return { ...request, target: request.target.focus, params: { ...request.params, preserveFocus: true } };
}

async function ensureReady(_ctx: unknown, state: PlatformReadyState, signal?: AbortSignal): Promise<PlatformReadyState> {
	const diagnostics = await androidHelper.command<any>("diagnostics", {}, { signal, timeoutMs: 10_000 });
	if (diagnostics?.protocolVersion !== ANDROID_HELPER_PROTOCOL_VERSION) {
		throw new Error(
			`Android helper protocol mismatch: expected ${ANDROID_HELPER_PROTOCOL_VERSION}, got ${diagnostics?.protocolVersion ?? "unknown"}. Rebuild/reinstall the Android helper.`,
		);
	}
	assertPlatformArchitecture("Android", diagnostics);
	if (diagnostics?.accessibility === false) {
		throw new Error("Android accessibility service is unavailable. Enable Computerly in Android Settings → Accessibility.");
	}
	return { ...state, lastPermissionCheckAt: Date.now(), helperDiagnostics: diagnostics };
}

export const androidBackend: ComputerUsePlatformBackend = {
	name: "android",
	shutdown(): void {
		androidHelper.dispose();
	},
	ensureReady,
	async listApps(signal?: AbortSignal): Promise<PlatformApp[]> {
		return parseApps(await androidHelper.command("listApps", {}, { signal }));
	},
	async listRoots(query: PlatformRootQuery, signal?: AbortSignal): Promise<PlatformRoot[]> {
		return parseRoots(
			await androidHelper.command(
				"listRoots",
				{
					...(Number.isFinite(query.pid) ? { pid: Math.trunc(query.pid!) } : {}),
					...(query.title?.trim() ? { title: query.title.trim() } : {}),
				},
				{ signal },
			),
		);
	},
	async getFrontmost(signal?: AbortSignal): Promise<PlatformFrontmostResult> {
		const raw = await androidHelper.command<any>("getFrontmost", {}, { signal });
		const pid = Math.trunc(toFiniteNumber(raw?.pid, NaN));
		if (!Number.isFinite(pid) || pid <= 0) {
			throw new Error("No active Android window was available.");
		}
		return {
			appName: toOptionalString(raw?.appName) ?? "Android",
			bundleId: toOptionalString(raw?.bundleId),
			pid,
			windowTitle: toOptionalString(raw?.windowTitle),
			windowId: Number.isFinite(raw?.windowId) ? Math.trunc(raw.windowId) : undefined,
			rootRef: toOptionalString(raw?.rootRef),
		};
	},
	async focusWindow(target: PlatformTarget, signal?: AbortSignal): Promise<PlatformFocusWindowResult> {
		return await androidHelper.command<PlatformFocusWindowResult>("focusWindow", { ...target }, { signal });
	},
	async observe(request: PlatformObserveRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<LookResponse> {
		return parseLookResponse(
			await androidHelper.command(
				"look",
				{
					...request.target,
					baseLookId: request.baseLookId,
					maxDimension: request.maxDimension,
					readText: request.readText,
					scopeRef: request.scopeRef,
					includeImage: request.includeImage,
				},
				options,
			),
		);
	},
	async act(request: PlatformActRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult> {
		return await androidHelper.command<HelperActResult>("act", helperAction(request), options);
	},
	async actBatch(requests: PlatformActRequest[], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult> {
		return await androidHelper.command<HelperActResult>("actBatch", { actions: requests.map(helperAction) }, options);
	},
	async readText(args: PlatformReadTextRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PlatformReadTextResponse> {
		return await androidHelper.command("androidReadText", { ...args }, options);
	},
	async waitFor(args: PlatformWaitForRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PlatformWaitForResponse> {
		return await androidHelper.command("androidWaitFor", { ...args }, options);
	},
	isBrowserApp(appName: string, bundleId?: string): boolean {
		return classifyAndroidBrowser(appName, bundleId) !== false;
	},
	isChromeFamilyApp(appName: string, bundleId?: string): boolean {
		return classifyAndroidBrowser(appName, bundleId) === "chromium";
	},
	async openBrowserLocation(_target: { appName: string; bundleId?: string }, url: string, signal?: AbortSignal): Promise<boolean> {
		await androidHelper.command("openBrowserLocation", { url }, { signal, timeoutMs: 10_000 });
		return true;
	},
};
