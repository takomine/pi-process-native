import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import extension from "../src/index.ts";

const windowsTest = process.platform === "win32" ? test : test.skip;

windowsTest("extension registers one process tool and cleans up on shutdown", async () => {
  const previousConfig = process.env.PI_PROCESS_NATIVE_CONFIG;
  process.env.PI_PROCESS_NATIVE_CONFIG = join(tmpdir(), `missing-process-native-${process.pid}.json`);
  try {
    const handlers = new Map();
    const tools = new Map();
    const commands = new Map();
    const pi = {
      on(name, handler) { handlers.set(name, handler); },
      registerTool(tool) { tools.set(tool.name, tool); },
      registerCommand(name, command) { commands.set(name, command); },
    };
    extension(pi);
    assert.deepEqual([...tools.keys()], ["process"]);
    assert.equal(commands.has("processes"), true);

    const context = {
      cwd: process.cwd(),
      sessionManager: { getSessionId: () => "test-session", getSessionFile: () => undefined },
      model: { provider: "test", id: "model" },
      thinkingLevel: "medium",
    };
    const result = await tools.get("process").execute("start", {
      action: "start",
      name: "extension-test",
      executable: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
    }, undefined, undefined, context);
    assert.match(result.content[0].text, /extension-test.*running/);
    await handlers.get("session_shutdown")({}, context);

    const listed = await tools.get("process").execute("list", { action: "list" }, undefined, undefined, context);
    assert.match(listed.content[0].text, /extension-test.*stopped/);
  } finally {
    if (previousConfig === undefined) delete process.env.PI_PROCESS_NATIVE_CONFIG;
    else process.env.PI_PROCESS_NATIVE_CONFIG = previousConfig;
  }
});
