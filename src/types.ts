export type ToolContentPart =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export interface ToolResult<T = unknown> {
	content: ToolContentPart[];
	details: T;
}

export type ToolUpdateCallback<T = unknown> = (partialResult: ToolResult<T>) => void;

export interface ToolPromptUi {
	select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
	notify(message: string, level?: "info" | "warning" | "error"): void;
}

export interface ToolContext {
	cwd: string;
	hasUI: boolean;
	ui?: ToolPromptUi;
	sessionManager?: {
		getBranch(): unknown[];
	};
}
