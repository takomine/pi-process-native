import assert from "node:assert/strict";
import test from "node:test";
import { LogBuffer } from "../src/log-buffer.ts";

test("log buffer retains a bounded UTF-8 tail", () => {
  const logs = new LogBuffer(12);
  logs.append("stdout", "中文中文中文");
  const result = logs.text();
  assert.ok(Buffer.byteLength(result.text, "utf8") <= 12);
  assert.doesNotMatch(result.text, /�/);
  assert.ok(result.discardedBytes > 0);
});

test("oversized chunks count all previously buffered bytes as discarded", () => {
  const logs = new LogBuffer(12);
  logs.append("stdout", "old-data");
  logs.append("stdout", "abcdefghijklmnopqrst");
  const result = logs.text();
  assert.equal(Buffer.byteLength(result.text, "utf8"), 12);
  assert.equal(result.discardedBytes, 16);
});

test("log cursors return only later entries", () => {
  const logs = new LogBuffer(1024);
  logs.append("stdout", "one\n");
  const cursor = logs.text().nextSequence;
  logs.append("stderr", "two\n");
  assert.equal(logs.text({ afterSequence: cursor }).text, "two\n");
});

test("line selection keeps the tail", () => {
  const logs = new LogBuffer(1024);
  logs.append("stdout", "one\ntwo\nthree\n");
  assert.equal(logs.text({ lines: 2 }).text, "two\nthree\n");
});
