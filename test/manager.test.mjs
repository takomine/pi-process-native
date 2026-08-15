import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { ProcessManager } from "../src/manager.ts";

function manager(overrides = {}) { return new ProcessManager({ ...DEFAULT_CONFIG, ...overrides }); }

function nodeSpec(script, extra = {}) {
  return { executable: process.execPath, args: ["-e", script], cwd: process.cwd(), ...extra };
}

test("starts an executable and detects readiness across output chunks", async () => {
  const processes = manager();
  const result = await processes.start(nodeSpec(
    "process.stdout.write('REA'); setTimeout(() => process.stdout.write('DY\\n'), 30); setInterval(() => {}, 1000)",
    { name: "ready-test", readyText: "READY", readyTimeoutSeconds: 2 },
  ));
  assert.equal(result.process.state, "ready");
  assert.match(processes.logs("ready-test").text, /READY/);
  const stopped = await processes.stop("ready-test", 1);
  assert.equal(stopped.state, "stopped");
});

test("wait observes a native exit code", async () => {
  const processes = manager();
  const started = await processes.start(nodeSpec("console.error('failed'); process.exit(7)"));
  const result = await processes.wait(started.process.id, 2);
  assert.equal(result.completed, true);
  assert.equal(result.process.exitCode, 7);
  assert.equal(result.process.state, "failed");
  assert.match(processes.logs(started.process.id).text, /failed/);
});

test("readiness timeout stops the process by default", async () => {
  const processes = manager();
  const result = await processes.start(nodeSpec("setInterval(() => {}, 1000)", {
    readyText: "never", readyTimeoutSeconds: 0.1,
  }));
  assert.equal(result.readyTimedOut, true);
  assert.equal(result.process.state, "stopped");
});

test("cancelling startup stops the new process", async () => {
  const processes = manager({ defaultStopTimeoutSeconds: 0.2 });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(
    () => processes.start(nodeSpec("setInterval(() => {}, 1000)", { readyText: "never", readyTimeoutSeconds: 30 }), controller.signal),
    /aborted/,
  );
  assert.equal(processes.list()[0].state, "stopped");
});

test("active process names and limits are enforced", async () => {
  const processes = manager({ maxProcesses: 1, defaultStopTimeoutSeconds: 0.2 });
  const started = await processes.start(nodeSpec("setInterval(() => {}, 1000)", { name: "server" }));
  assert.equal(started.process.state, "running");
  await assert.rejects(() => processes.start(nodeSpec("setInterval(() => {}, 1000)", { name: "other" })), /Maximum active/);
  await processes.stopAll();
});
