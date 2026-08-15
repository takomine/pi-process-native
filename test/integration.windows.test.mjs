import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { ProcessManager } from "../src/manager.ts";

const windowsTest = process.platform === "win32" ? test : test.skip;

windowsTest("runs a multiline Unicode PowerShell command in the background", async () => {
  const manager = new ProcessManager(DEFAULT_CONFIG);
  const result = await manager.start({
    command: "$value = '中文 ✓'\nWrite-Output $value",
    cwd: process.cwd(),
  });
  const completed = await manager.wait(result.process.id, 5);
  assert.equal(completed.process.exitCode, 0);
  assert.match(manager.logs(result.process.id).text, /中文 ✓/);
});

windowsTest("stops a PowerShell process tree", async () => {
  const manager = new ProcessManager(DEFAULT_CONFIG);
  const result = await manager.start({ command: "Start-Sleep -Seconds 30", cwd: process.cwd(), name: "sleep" });
  assert.ok(result.process.pid);
  const stopped = await manager.stop("sleep", 1);
  assert.equal(stopped.state, "stopped");
});
