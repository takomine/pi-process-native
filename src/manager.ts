import { access } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { randomBytes } from "node:crypto";
import type { ProcessNativeConfig } from "./config.ts";
import { LogBuffer } from "./log-buffer.ts";
import { powerShellInvocation, resolvePowerShell, type PowerShellRuntime } from "./runtime.ts";

export type ProcessState = "starting" | "running" | "ready" | "stopping" | "stopped" | "exited" | "failed";
export type TerminalProcessState = "stopped" | "exited" | "failed";

export interface StartSpec {
	name?: string;
	command?: string;
	executable?: string;
	args?: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
	readyText?: string;
	readyTimeoutSeconds?: number;
	stopOnReadyTimeout?: boolean;
}

export interface ProcessSnapshot {
	id: string;
	name?: string;
	pid?: number;
	state: ProcessState;
	command: string;
	cwd: string;
	startedAt: number;
	readyAt?: number;
	exitedAt?: number;
	exitCode?: number | null;
	error?: string;
	readyText?: string;
	logBytes: number;
	discardedLogBytes: number;
}

interface ManagedProcess {
	id: string;
	name?: string;
	spec: StartSpec;
	child: ChildProcess;
	state: ProcessState;
	startedAt: number;
	readyAt?: number;
	exitedAt?: number;
	exitCode?: number | null;
	error?: string;
	logs: LogBuffer;
	events: EventEmitter;
	readinessWindow: string;
	stopRequested: boolean;
	stdioCleanupTimer?: NodeJS.Timeout;
}

function isTerminal(state: ProcessState): state is TerminalProcessState {
	return state === "stopped" || state === "exited" || state === "failed";
}

async function runTaskkill(pid: number, force: boolean, timeoutMilliseconds: number): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const args = ["/PID", String(pid), "/T"];
		if (force) args.push("/F");
		let child: ChildProcess;
		let settled = false;
		let timer: NodeJS.Timeout | undefined;
		const finish = (result: boolean) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve(result);
		};
		try {
			child = spawn("taskkill.exe", args, { stdio: "ignore", windowsHide: true });
		} catch {
			finish(false);
			return;
		}
		child.once("error", () => finish(false));
		child.once("close", (code) => finish(code === 0));
		timer = setTimeout(() => {
			child.kill();
			finish(false);
		}, timeoutMilliseconds);
		timer.unref();
	});
}

export class ProcessManager {
	private readonly records = new Map<string, ManagedProcess>();
	private readonly config: ProcessNativeConfig;
	private runtime?: PowerShellRuntime;
	private readonly taskkill: typeof runTaskkill;
	private shuttingDown = false;
	private pendingStarts = 0;
	private readonly pendingNames = new Set<string>();
	private readonly pendingStartWaiters = new Set<() => void>();

	constructor(config: ProcessNativeConfig, taskkill: typeof runTaskkill = runTaskkill) {
		this.config = config;
		this.taskkill = taskkill;
	}

	private createId(): string {
		let id: string;
		do id = `proc-${randomBytes(3).toString("hex")}`; while (this.records.has(id));
		return id;
	}

	private resolve(idOrName: string): ManagedProcess {
		const direct = this.records.get(idOrName);
		if (direct) return direct;
		const named = [...this.records.values()].filter((record) => record.name === idOrName);
		if (named.length === 0) throw new Error(`Unknown process: ${idOrName}`);
		return named[named.length - 1];
	}

	private snapshot(record: ManagedProcess): ProcessSnapshot {
		return {
			id: record.id,
			name: record.name,
			pid: record.child.pid,
			state: record.state,
			command: record.spec.command ?? [record.spec.executable, ...(record.spec.args ?? [])].join(" "),
			cwd: record.spec.cwd,
			startedAt: record.startedAt,
			readyAt: record.readyAt,
			exitedAt: record.exitedAt,
			exitCode: record.exitCode,
			error: record.error,
			readyText: record.spec.readyText,
			logBytes: record.logs.sizeBytes,
			discardedLogBytes: record.logs.discardedBytes,
		};
	}

	private notify(record: ManagedProcess): void {
		record.events.emit("change");
	}

	private activeCount(): number {
		return [...this.records.values()].filter((record) => !isTerminal(record.state)).length;
	}

	private reserveStart(name?: string): () => void {
		if (this.shuttingDown) throw new Error("Process manager is shutting down");
		if (this.activeCount() + this.pendingStarts >= this.config.maxProcesses) {
			throw new Error(`Maximum active process count (${this.config.maxProcesses}) reached`);
		}
		if (name && (this.pendingNames.has(name) || [...this.records.values()].some((record) => record.name === name && !isTerminal(record.state)))) {
			throw new Error(`An active process named ${JSON.stringify(name)} already exists`);
		}
		this.pendingStarts++;
		if (name) this.pendingNames.add(name);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.pendingStarts--;
			if (name) this.pendingNames.delete(name);
			if (this.pendingStarts === 0) {
				for (const resolve of this.pendingStartWaiters) resolve();
				this.pendingStartWaiters.clear();
			}
		};
	}

	private waitForPendingStarts(): Promise<void> {
		if (this.pendingStarts === 0) return Promise.resolve();
		return new Promise((resolve) => this.pendingStartWaiters.add(resolve));
	}

	private pruneCompleted(): void {
		const completed = [...this.records.values()]
			.filter((record) => isTerminal(record.state))
			.sort((a, b) => b.startedAt - a.startedAt);
		for (const record of completed.slice(32)) this.records.delete(record.id);
	}

	async start(spec: StartSpec, signal?: AbortSignal): Promise<{ process: ProcessSnapshot; readyTimedOut: boolean }> {
		if (Boolean(spec.command) === Boolean(spec.executable)) throw new Error("Provide exactly one of command or executable");
		if (spec.readyText === "") throw new Error("readyText must not be empty");
		const releaseStart = this.reserveStart(spec.name);
		try {
			await access(spec.cwd);
			if (this.shuttingDown) throw new Error("Process manager is shutting down");

		let executable: string;
		let args: string[];
		let stdin: string | undefined;
		if (spec.command) {
			this.runtime ??= resolvePowerShell(this.config);
			const invocation = powerShellInvocation(this.runtime, this.config, spec.command);
			executable = invocation.executable;
			args = invocation.args;
			stdin = invocation.stdin;
		} else {
			executable = spec.executable!;
			args = spec.args ?? [];
		}

		const child = spawn(executable, args, {
			cwd: spec.cwd,
			env: spec.env ?? process.env,
			stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			windowsHide: true,
			shell: false,
		});
		const record: ManagedProcess = {
			id: this.createId(), name: spec.name, spec, child, state: "starting", startedAt: Date.now(),
			logs: new LogBuffer(this.config.maxBufferBytesPerProcess), events: new EventEmitter(), readinessWindow: "", stopRequested: false,
		};
		this.records.set(record.id, record);
		releaseStart();
		this.pruneCompleted();

		const append = (stream: "stdout" | "stderr", text: string) => {
			record.logs.append(stream, text);
			if (spec.readyText && record.state !== "ready") {
				record.readinessWindow = (record.readinessWindow + text).slice(-Math.max(8192, spec.readyText.length * 2));
				if (record.readinessWindow.includes(spec.readyText)) {
					record.state = "ready";
					record.readyAt = Date.now();
					this.notify(record);
				}
			}
		};
		const stdoutDecoder = new StringDecoder("utf8");
		const stderrDecoder = new StringDecoder("utf8");
		child.stdout?.on("data", (data: Buffer) => append("stdout", stdoutDecoder.write(data)));
		child.stderr?.on("data", (data: Buffer) => append("stderr", stderrDecoder.write(data)));
		child.stdout?.once("end", () => append("stdout", stdoutDecoder.end()));
		child.stderr?.once("end", () => append("stderr", stderrDecoder.end()));
		child.once("spawn", () => {
			if (record.state === "starting") record.state = "running";
			this.notify(record);
		});
		child.once("error", (error) => {
			record.state = "failed";
			record.error = error.message;
			record.exitedAt = Date.now();
			this.notify(record);
			this.pruneCompleted();
		});
		child.once("exit", (code) => {
			record.exitCode = code;
			record.exitedAt = Date.now();
			record.state = record.stopRequested ? "stopped" : code === 0 ? "exited" : "failed";
			this.notify(record);
			// Descendants can inherit stdio. Do not retain those handles forever.
			record.stdioCleanupTimer = setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
			}, 1000);
			this.pruneCompleted();
		});
		if (stdin !== undefined) {
			child.stdin?.on("error", () => {});
			child.stdin?.end(stdin, "utf8");
		}

		let abortStop: Promise<ProcessSnapshot> | undefined;
		const onAbort = () => { abortStop ??= this.stop(record.id); };
		if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });
		try {
			await this.waitFor(record, (item) => item.state !== "starting", 10, signal);
			if (signal?.aborted) {
				if (abortStop) await abortStop;
				throw new Error("aborted");
			}
			if (record.state === "failed" && !record.child.pid) throw new Error(record.error ?? "Process failed to start");
			if (!spec.readyText || record.state === "ready" || isTerminal(record.state)) return { process: this.snapshot(record), readyTimedOut: false };
			const timeout = spec.readyTimeoutSeconds ?? this.config.defaultReadyTimeoutSeconds;
			const reached = await this.waitFor(record, (item) => item.state === "ready" || isTerminal(item.state), timeout, signal);
			if (signal?.aborted) {
				if (abortStop) await abortStop;
				throw new Error("aborted");
			}
			if (!reached) {
				if (spec.stopOnReadyTimeout ?? true) await this.stop(record.id);
				return { process: this.snapshot(record), readyTimedOut: true };
			}
			return { process: this.snapshot(record), readyTimedOut: false };
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
		} finally {
			releaseStart();
		}
	}

	private waitFor(record: ManagedProcess, predicate: (record: ManagedProcess) => boolean, timeoutSeconds: number | undefined, signal?: AbortSignal): Promise<boolean> {
		if (predicate(record)) return Promise.resolve(true);
		if (signal?.aborted) return Promise.resolve(false);
		return new Promise((resolve) => {
			let timer: NodeJS.Timeout | undefined;
			const finish = (result: boolean) => {
				if (timer) clearTimeout(timer);
				record.events.removeListener("change", onChange);
				signal?.removeEventListener("abort", onAbort);
				resolve(result);
			};
			const onChange = () => { if (predicate(record)) finish(true); };
			const onAbort = () => finish(false);
			record.events.on("change", onChange);
			signal?.addEventListener("abort", onAbort, { once: true });
			if (timeoutSeconds !== undefined) timer = setTimeout(() => finish(false), timeoutSeconds * 1000);
		});
	}

	list(): ProcessSnapshot[] {
		return [...this.records.values()].sort((a, b) => b.startedAt - a.startedAt).map((record) => this.snapshot(record));
	}

	status(id: string): ProcessSnapshot { return this.snapshot(this.resolve(id)); }

	logs(id: string, options: { lines?: number; afterSequence?: number } = {}) {
		const record = this.resolve(id);
		return { process: this.snapshot(record), ...record.logs.text(options) };
	}

	async wait(id: string, timeoutSeconds?: number, signal?: AbortSignal): Promise<{ process: ProcessSnapshot; completed: boolean }> {
		const record = this.resolve(id);
		const completed = await this.waitFor(record, (item) => isTerminal(item.state), timeoutSeconds, signal);
		return { process: this.snapshot(record), completed };
	}

	async stop(id: string, timeoutSeconds = this.config.defaultStopTimeoutSeconds): Promise<ProcessSnapshot> {
		const record = this.resolve(id);
		if (isTerminal(record.state)) return this.snapshot(record);
		if (record.state === "stopping") {
			const stopped = await this.waitFor(record, (item) => isTerminal(item.state), timeoutSeconds);
			if (!stopped) throw new Error(`Unable to confirm that process ${record.name ?? record.id} stopped`);
			return this.snapshot(record);
		}
		record.stopRequested = true;
		record.state = "stopping";
		this.notify(record);
		const pid = record.child.pid;
		if (pid) {
			const taskkillTimeoutMilliseconds = Math.max(1000, Math.min(timeoutSeconds * 1000, 5000));
			await this.taskkill(pid, false, taskkillTimeoutMilliseconds);
			// Windows console processes rarely respond to taskkill without /F.
			// Keep the graceful phase short, then terminate the full tree.
			const gracefulSeconds = Math.min(timeoutSeconds, 1);
			const stopped = await this.waitFor(record, (item) => isTerminal(item.state), gracefulSeconds);
			if (!stopped) {
				await this.taskkill(pid, true, taskkillTimeoutMilliseconds);
				await this.waitFor(record, (item) => isTerminal(item.state), Math.min(timeoutSeconds, 5));
			}
		} else {
			record.state = "stopped";
			record.exitedAt = Date.now();
			this.notify(record);
			this.pruneCompleted();
		}
		if (!isTerminal(record.state)) {
			record.error = `Unable to confirm that process ${record.name ?? record.id} stopped`;
			throw new Error(record.error);
		}
		return this.snapshot(record);
	}

	async stopAll(): Promise<ProcessSnapshot[]> {
		this.shuttingDown = true;
		try {
			await this.waitForPendingStarts();
			const active = [...this.records.values()].filter((record) => !isTerminal(record.state));
			const results = await Promise.allSettled(active.map((record) => this.stop(record.id)));
			const failures = results
				.filter((result): result is PromiseRejectedResult => result.status === "rejected")
				.map((result) => result.reason);
			if (failures.length > 0) throw new AggregateError(failures, `Failed to stop ${failures.length} managed process${failures.length === 1 ? "" : "es"}`);
			return this.list();
		} finally {
			this.shuttingDown = false;
		}
	}
}
