import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CONFIG_FILE_NAME, ConfigError, DEFAULT_CONFIG, loadConfig } from "../src/config.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pi-process-native-"));
  return { dir, path: join(dir, CONFIG_FILE_NAME), close: () => rmSync(dir, { recursive: true, force: true }) };
}

test("missing configuration uses defaults", () => {
  const f = fixture();
  try { assert.deepEqual(loadConfig(f.dir, {}).config, DEFAULT_CONFIG); } finally { f.close(); }
});

test("file configuration and environment overrides are validated", () => {
  const f = fixture();
  try {
    writeFileSync(f.path, JSON.stringify({ maxProcesses: 4, loadPowerShellProfile: true }));
    const result = loadConfig(f.dir, { PI_PROCESS_NATIVE_MAX_PROCESSES: "6" }).config;
    assert.equal(result.maxProcesses, 6);
    assert.equal(result.loadPowerShellProfile, true);
    writeFileSync(f.path, JSON.stringify({ unknown: true }));
    assert.throws(() => loadConfig(f.dir, {}), ConfigError);
  } finally { f.close(); }
});

test("numeric limits reject unsafe and fractional values", () => {
  const f = fixture();
  try {
    assert.throws(() => loadConfig(f.dir, { PI_PROCESS_NATIVE_MAX_PROCESSES: "0" }), /between 1 and 64/);
    assert.throws(() => loadConfig(f.dir, { PI_PROCESS_NATIVE_MAX_BUFFER_BYTES: "12" }), /between 65536/);
    assert.throws(() => loadConfig(f.dir, { PI_PROCESS_NATIVE_MAX_PROCESSES: "1.5" }), /must be an integer/);
    writeFileSync(f.path, JSON.stringify({ maxBufferBytesPerProcess: 65536.5 }));
    assert.throws(() => loadConfig(f.dir, {}), /must be an integer/);
  } finally { f.close(); }
});
