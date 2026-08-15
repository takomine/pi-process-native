import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { spawnSync } from "node:child_process";
import type { ProcessNativeConfig } from "./config.ts";

const KNOWN_PATH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
const PROBE = "[Console]::Out.Write($PSVersionTable.PSVersion.ToString())";

export interface PowerShellRuntime { executable: string; version: string }

function pathCandidates(): string[] {
	const result = spawnSync("where.exe", ["pwsh.exe"], { encoding: "utf8", timeout: 5000, windowsHide: true });
	const found = result.status === 0 ? result.stdout.split(/\r?\n/).map((item) => item.trim()).filter(Boolean) : [];
	return [...found, KNOWN_PATH];
}

export function resolvePowerShell(config: ProcessNativeConfig): PowerShellRuntime {
	const candidates = config.powerShellExecutable === "auto" ? pathCandidates() : [config.powerShellExecutable];
	const seen = new Set<string>();
	const failures: string[] = [];
	for (const candidate of candidates) {
		const executable = win32.normalize(candidate);
		const key = executable.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		if (!win32.isAbsolute(executable) || !existsSync(executable)) {
			failures.push(`${executable}: file not found`);
			continue;
		}
		const result = spawnSync(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PROBE], {
			encoding: "utf8", timeout: 5000, windowsHide: true,
		});
		const version = result.status === 0 ? result.stdout.trim() : "";
		if (!/^\d+(?:\.\d+){1,3}/.test(version) || Number(version.split(".")[0]) < 7) {
			failures.push(`${executable}: PowerShell 7 probe failed`);
			continue;
		}
		return { executable, version };
	}
	throw new Error(`PowerShell 7 was not found. ${failures.join("; ")} Install PowerShell 7 or configure powerShellExecutable.`);
}

const PREFIX = [
	"$__pi_utf8 = [System.Text.UTF8Encoding]::new($false)",
	"[Console]::InputEncoding = $__pi_utf8",
	"[Console]::OutputEncoding = $__pi_utf8",
	"$OutputEncoding = $__pi_utf8",
	"$PSStyle.OutputRendering = 'PlainText'",
	"$global:LASTEXITCODE = $null",
].join("; ") + "; ";
const EPILOGUE = "\n; $__pi_ok = $?; if ($__pi_ok) { exit 0 } elseif ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { exit $global:LASTEXITCODE } else { exit 1 }";
const BOOTSTRAP = "$__pi_source = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String([Console]::In.ReadToEnd())); & ([ScriptBlock]::Create($__pi_source))";

export function powerShellInvocation(runtime: PowerShellRuntime, config: ProcessNativeConfig, command: string): { executable: string; args: string[]; stdin: string } {
	const args = ["-NoLogo"];
	if (!config.loadPowerShellProfile) args.push("-NoProfile");
	args.push("-NonInteractive", "-Command", BOOTSTRAP);
	return {
		executable: runtime.executable,
		args,
		stdin: Buffer.from(`${PREFIX}${command}${EPILOGUE}`, "utf8").toString("base64"),
	};
}
