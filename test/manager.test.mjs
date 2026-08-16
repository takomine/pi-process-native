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

test("concurrent starts reserve active slots", async () => {
  const processes = manager({ maxProcesses: 1, defaultStopTimeoutSeconds: 0.2 });
  const results = await Promise.allSettled([
    processes.start(nodeSpec("setInterval(() => {}, 1000)", { name: "first" })),
    processes.start(nodeSpec("setInterval(() => {}, 1000)", { name: "second" })),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.match(results.find((result) => result.status === "rejected").reason.message, /Maximum active/);
  await processes.stopAll();
});

test("concurrent starts reserve process names", async () => {
  const processes = manager({ maxProcesses: 2, defaultStopTimeoutSeconds: 0.2 });
  const results = await Promise.allSettled([
    processes.start(nodeSpec("setInterval(() => {}, 1000)", { name: "shared" })),
    processes.start(nodeSpec("setInterval(() => {}, 1000)", { name: "shared" })),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.match(results.find((result) => result.status === "rejected").reason.message, /already exists/);
  await processes.stopAll();
});

test("shutdown cancels a start that is pending filesystem validation", async () => {
  const processes = manager();
  const starting = processes.start(nodeSpec("setInterval(() => {}, 1000)", { name: "late" }));
  const stopping = processes.stopAll();
  await assert.rejects(starting, /shutting down/);
  await stopping;
  assert.deepEqual(processes.list(), []);
});

test("spawn failures are recorded and reported", async () => {
  const processes = manager();
  await assert.rejects(
    () => processes.start({ executable: "Z:\\missing\\pi-process-native.exe", cwd: process.cwd() }),
    /ENOENT|failed to start/i,
  );
  assert.equal(processes.list()[0].state, "failed");
});

test("readiness timeout can leave the process running", async () => {
  const processes = manager({ defaultStopTimeoutSeconds: 0.2 });
  const result = await processes.start(nodeSpec("setInterval(() => {}, 1000)", {
    readyText: "never", readyTimeoutSeconds: 0.1, stopOnReadyTimeout: false,
  }));
  assert.equal(result.readyTimedOut, true);
  assert.equal(result.process.state, "running");
  await processes.stopAll();
});

test("concurrent stop calls are idempotent", async () => {
  const processes = manager({ defaultStopTimeoutSeconds: 2 });
  await processes.start(nodeSpec("setInterval(() => {}, 1000)", { name: "stop-twice" }));
  const stopped = await Promise.all([processes.stop("stop-twice", 2), processes.stop("stop-twice", 2)]);
  assert.ok(stopped.every((snapshot) => snapshot.state === "stopped"));
});

test("stop reports an unconfirmed termination", async () => {
  const processes = new ProcessManager(
    { ...DEFAULT_CONFIG, defaultStopTimeoutSeconds: 0.05 },
    async () => false,
  );
  const started = await processes.start(nodeSpec("setTimeout(() => {}, 300)"));
  await assert.rejects(() => processes.stop(started.process.id, 0.05), /Unable to confirm/);
  const completed = await processes.wait(started.process.id, 2);
  assert.equal(completed.completed, true);
});

test("stopAll attempts every process before reporting failures", async () => {
  const processes = new ProcessManager(
    { ...DEFAULT_CONFIG, maxProcesses: 2, defaultStopTimeoutSeconds: 0.05 },
    async () => false,
  );
  const first = await processes.start(nodeSpec("setTimeout(() => {}, 300)"));
  const second = await processes.start(nodeSpec("setTimeout(() => {}, 300)"));
  await assert.rejects(() => processes.stopAll(), AggregateError);
  assert.ok(processes.list().every((snapshot) => snapshot.state === "stopping"));
  await Promise.all([processes.wait(first.process.id, 2), processes.wait(second.process.id, 2)]);
});

test("completed records are pruned to the documented limit", async () => {
  const processes = manager();
  for (let index = 0; index < 34; index++) {
    const started = await processes.start(nodeSpec(""));
    await processes.wait(started.process.id, 2);
  }
  assert.equal(processes.list().length, 32);
});
