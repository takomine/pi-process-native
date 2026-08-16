import { readFileSync } from "node:fs";
import { join, win32 } from "node:path";

export const CONFIG_FILE_NAME = "process-native.json";

export interface ProcessNativeConfig {
	powerShellExecutable: "auto" | string;
	loadPowerShellProfile: boolean;
	maxProcesses: number;
	maxBufferBytesPerProcess: number;
	defaultReadyTimeoutSeconds: number;
	defaultStopTimeoutSeconds: number;
}

export const DEFAULT_CONFIG: Readonly<ProcessNativeConfig> = Object.freeze({
	powerShellExecutable: "auto",
	loadPowerShellProfile: false,
	maxProcesses: 8,
	maxBufferBytesPerProcess: 1024 * 1024,
	defaultReadyTimeoutSeconds: 30,
	defaultStopTimeoutSeconds: 5,
});

const CONFIG_KEYS = new Set<keyof ProcessNativeConfig>(
	Object.keys(DEFAULT_CONFIG) as Array<keyof ProcessNativeConfig>,
);

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

function booleanValue(value: unknown, field: string, source: string): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		switch (value.trim().toLowerCase()) {
			case "1": case "true": case "yes": case "on": return true;
			case "0": case "false": case "no": case "off": return false;
		}
	}
	throw new ConfigError(`${source}: ${field} must be a boolean`);
}

function numberValue(value: unknown, field: string, source: string, minimum: number, maximum: number): number {
	const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
	if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
		throw new ConfigError(`${source}: ${field} must be between ${minimum} and ${maximum}`);
	}
	return parsed;
}

function integerValue(value: unknown, field: string, source: string, minimum: number, maximum: number): number {
	const parsed = numberValue(value, field, source, minimum, maximum);
	if (!Number.isInteger(parsed)) throw new ConfigError(`${source}: ${field} must be an integer`);
	return parsed;
}

function executableValue(value: unknown, source: string): "auto" | string {
	if (typeof value !== "string" || !value.trim()) {
		throw new ConfigError(`${source}: powerShellExecutable must be "auto" or an absolute path`);
	}
	const result = value.trim();
	if (result.toLowerCase() === "auto") return "auto";
	if (!win32.isAbsolute(result)) throw new ConfigError(`${source}: powerShellExecutable must be an absolute Windows path`);
	return result;
}

function parseObject(value: unknown, source: string): Partial<ProcessNativeConfig> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new ConfigError(`${source}: configuration must be a JSON object`);
	}
	const input = value as Record<string, unknown>;
	const unknown = Object.keys(input).filter((key) => !CONFIG_KEYS.has(key as keyof ProcessNativeConfig));
	if (unknown.length) throw new ConfigError(`${source}: unknown configuration field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);
	const result: Partial<ProcessNativeConfig> = {};
	if ("powerShellExecutable" in input) result.powerShellExecutable = executableValue(input.powerShellExecutable, source);
	if ("loadPowerShellProfile" in input) result.loadPowerShellProfile = booleanValue(input.loadPowerShellProfile, "loadPowerShellProfile", source);
	if ("maxProcesses" in input) result.maxProcesses = integerValue(input.maxProcesses, "maxProcesses", source, 1, 64);
	if ("maxBufferBytesPerProcess" in input) result.maxBufferBytesPerProcess = integerValue(input.maxBufferBytesPerProcess, "maxBufferBytesPerProcess", source, 64 * 1024, 10 * 1024 * 1024);
	if ("defaultReadyTimeoutSeconds" in input) result.defaultReadyTimeoutSeconds = numberValue(input.defaultReadyTimeoutSeconds, "defaultReadyTimeoutSeconds", source, 0.1, 3600);
	if ("defaultStopTimeoutSeconds" in input) result.defaultStopTimeoutSeconds = numberValue(input.defaultStopTimeoutSeconds, "defaultStopTimeoutSeconds", source, 0.1, 60);
	return result;
}

function parseEnvironment(env: NodeJS.ProcessEnv): Partial<ProcessNativeConfig> {
	const source = (name: string) => `environment variable ${name}`;
	const result: Partial<ProcessNativeConfig> = {};
	if (env.PI_PROCESS_NATIVE_PWSH_EXECUTABLE !== undefined) result.powerShellExecutable = executableValue(env.PI_PROCESS_NATIVE_PWSH_EXECUTABLE, source("PI_PROCESS_NATIVE_PWSH_EXECUTABLE"));
	if (env.PI_PROCESS_NATIVE_LOAD_PROFILE !== undefined) result.loadPowerShellProfile = booleanValue(env.PI_PROCESS_NATIVE_LOAD_PROFILE, "loadPowerShellProfile", source("PI_PROCESS_NATIVE_LOAD_PROFILE"));
	if (env.PI_PROCESS_NATIVE_MAX_PROCESSES !== undefined) result.maxProcesses = integerValue(env.PI_PROCESS_NATIVE_MAX_PROCESSES, "maxProcesses", source("PI_PROCESS_NATIVE_MAX_PROCESSES"), 1, 64);
	if (env.PI_PROCESS_NATIVE_MAX_BUFFER_BYTES !== undefined) result.maxBufferBytesPerProcess = integerValue(env.PI_PROCESS_NATIVE_MAX_BUFFER_BYTES, "maxBufferBytesPerProcess", source("PI_PROCESS_NATIVE_MAX_BUFFER_BYTES"), 64 * 1024, 10 * 1024 * 1024);
	return result;
}

export function loadConfig(agentDir: string, env: NodeJS.ProcessEnv = process.env): { config: ProcessNativeConfig; path: string } {
	const path = env.PI_PROCESS_NATIVE_CONFIG?.trim() || join(agentDir, CONFIG_FILE_NAME);
	let file: Partial<ProcessNativeConfig> = {};
	try {
		file = parseObject(JSON.parse(readFileSync(path, "utf8")) as unknown, path);
	} catch (error) {
		if (error instanceof ConfigError) throw error;
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw new ConfigError(`${path}: unable to read configuration: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { path, config: { ...DEFAULT_CONFIG, ...file, ...parseEnvironment(env) } };
}
