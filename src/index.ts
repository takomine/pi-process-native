import { StringEnum } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	getAgentDir,
	truncateTail,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadConfig } from "./config.ts";
import { ProcessManager, type ProcessSnapshot } from "./manager.ts";

const Actions = StringEnum(["start", "list", "status", "logs", "wait", "stop"] as const);
const Parameters = Type.Object({
	action: Actions,
	id: Type.Optional(Type.String({ description: "Process id or name for status, logs, wait, or stop" })),
	name: Type.Optional(Type.String({ description: "Unique friendly name for a new process" })),
	command: Type.Optional(Type.String({ description: "PowerShell 7 command to run in the background" })),
	executable: Type.Optional(Type.String({ description: "Executable to spawn directly instead of command" })),
	args: Type.Optional(Type.Array(Type.String(), { description: "Arguments for executable mode" })),
	cwd: Type.Optional(Type.String({ description: "Working directory; defaults to the current project" })),
	env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Environment variable overrides" })),
	readyText: Type.Optional(Type.String({ description: "Literal output text that marks the process ready" })),
	readyTimeout: Type.Optional(Type.Number({ minimum: 0.1, maximum: 3600, description: "Seconds to wait for readyText or wait completion" })),
	stopOnReadyTimeout: Type.Optional(Type.Boolean({ description: "Stop when readiness times out; default true" })),
	lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Maximum recent log lines" })),
	afterSequence: Type.Optional(Type.Integer({ minimum: 0, description: "Return logs after this cursor" })),
});

function identifier(params: { id?: string }): string {
	if (!params.id?.trim()) throw new Error("id is required for this action");
	return params.id.trim();
}

function duration(snapshot: ProcessSnapshot): string {
	const end = snapshot.exitedAt ?? Date.now();
	const seconds = Math.max(0, (end - snapshot.startedAt) / 1000);
	return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

function formatProcess(snapshot: ProcessSnapshot): string {
	const identity = snapshot.name ? `${snapshot.name} (${snapshot.id})` : snapshot.id;
	const parts = [`${identity}: ${snapshot.state}`];
	if (snapshot.pid) parts.push(`PID ${snapshot.pid}`);
	if (snapshot.exitCode !== undefined) parts.push(`exit ${snapshot.exitCode ?? "unknown"}`);
	parts.push(duration(snapshot));
	return parts.join(" · ");
}

function formatList(snapshots: ProcessSnapshot[]): string {
	return snapshots.length === 0 ? "No managed processes." : snapshots.map(formatProcess).join("\n");
}

function boundedLogs(text: string, discardedBytes: number): string {
	const truncated = truncateTail(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	const notes: string[] = [];
	if (discardedBytes > 0) notes.push(`${discardedBytes} older buffered bytes were discarded`);
	if (truncated.truncated) notes.push("result was tail-truncated to Pi's output limit");
	return notes.length ? `${truncated.content}\n\n[${notes.join("; ")}.]` : truncated.content || "(no output)";
}

function sessionEnvironment(ctx: ExtensionContext, overrides?: Record<string, string>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
	env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
	const file = ctx.sessionManager.getSessionFile();
	if (file) env.PI_SESSION_FILE = file;
	if (ctx.model) {
		env.PI_PROVIDER = ctx.model.provider;
		env.PI_MODEL = ctx.model.id;
	}
	env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	return env;
}

export default function piProcessNative(pi: ExtensionAPI): void {
	if (process.platform !== "win32") {
		pi.on("session_start", (_event, ctx) => ctx.ui.notify("pi-process-native is Windows-only; no tool was registered.", "warning"));
		return;
	}

	let manager: ProcessManager | undefined;
	let setupError: string | undefined;
	let config: ReturnType<typeof loadConfig>["config"] | undefined;
	try {
		config = loadConfig(getAgentDir()).config;
		manager = new ProcessManager(config);
	} catch (error) {
		setupError = error instanceof Error ? error.message : String(error);
	}

	pi.on("session_start", (_event, ctx) => {
		if (setupError) ctx.ui.notify(`pi-process-native: ${setupError}`, "error");
	});

	if (!manager || !config) return;

	pi.registerTool({
		name: "process",
		label: "process",
		description: "Start, inspect, wait for, and stop bounded session-owned background processes on Windows. Processes are non-interactive and are stopped when the Pi session shuts down.",
		promptSnippet: "Manage long-running background processes",
		promptGuidelines: [
			"Use process for development servers, watchers, and other long-running non-interactive commands; use the active shell tool for foreground commands.",
			"Always inspect process logs with bounded lines and stop managed processes when they are no longer needed.",
		],
		parameters: Parameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			switch (params.action) {
				case "start": {
					const result = await manager.start({
						name: params.name?.trim() || undefined,
						command: params.command,
						executable: params.executable,
						args: params.args,
						cwd: params.cwd ?? ctx.cwd,
						env: sessionEnvironment(ctx, params.env),
						readyText: params.readyText,
						readyTimeoutSeconds: params.readyTimeout,
						stopOnReadyTimeout: params.stopOnReadyTimeout,
					}, signal);
					const logs = manager.logs(result.process.id, { lines: 40 });
					const prefix = result.readyTimedOut ? "Readiness timed out. " : "";
					return {
						content: [{ type: "text", text: `${prefix}${formatProcess(result.process)}\n\n${boundedLogs(logs.text, logs.discardedBytes)}` }],
						details: { ...result, logs },
					};
				}
				case "list": {
					const processes = manager.list();
					return { content: [{ type: "text", text: formatList(processes) }], details: { processes } };
				}
				case "status": {
					const process = manager.status(identifier(params));
					return { content: [{ type: "text", text: formatProcess(process) }], details: { process } };
				}
				case "logs": {
					const logs = manager.logs(identifier(params), { lines: params.lines ?? 200, afterSequence: params.afterSequence });
					return {
						content: [{ type: "text", text: `${formatProcess(logs.process)}\n\n${boundedLogs(logs.text, logs.discardedBytes)}\n\n[nextSequence: ${logs.nextSequence}]` }],
						details: logs,
					};
				}
				case "wait": {
					const result = await manager.wait(identifier(params), params.readyTimeout, signal);
					const logs = manager.logs(result.process.id, { lines: params.lines ?? 100 });
					return {
						content: [{ type: "text", text: `${result.completed ? "Completed" : "Wait ended before completion"}: ${formatProcess(result.process)}\n\n${boundedLogs(logs.text, logs.discardedBytes)}` }],
						details: { ...result, logs },
					};
				}
				case "stop": {
					const process = await manager.stop(identifier(params), params.readyTimeout);
					return { content: [{ type: "text", text: formatProcess(process) }], details: { process } };
				}
				default:
					throw new Error(`Unsupported process action: ${String(params.action)}`);
			}
		},
	});

	pi.registerCommand("processes", {
		description: "List or stop managed background processes",
		handler: async (args, ctx) => {
			const [action, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			try {
				if (action === "stop" && rest[0]) {
					ctx.ui.notify(formatProcess(await manager.stop(rest[0])), "info");
					return;
				}
				if (action === "stop-all") {
					await manager.stopAll();
					ctx.ui.notify("All managed processes stopped.", "info");
					return;
				}
				if (action === "logs" && rest[0]) {
					const logs = manager.logs(rest[0], { lines: 20 });
					ctx.ui.notify(boundedLogs(logs.text, logs.discardedBytes), "info");
					return;
				}
				ctx.ui.notify(formatList(manager.list()), "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.on("session_shutdown", async () => {
		await manager.stopAll();
	});
}
