// Tests for the JSONL request logger (src/logging.ts).
// A logging failure must never take down a request, so the "never throws"
// case is tested with a log dir that cannot be created.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestLogger, type RequestLogEntry } from "../src/logging.ts";

const FULL_ENTRY: RequestLogEntry = {
  ts: "2026-12-02T12:00:00.000Z",
  requestId: "req-1",
  ip: "192.168.1.50",
  method: "POST",
  path: "/api/v1/minutes",
  httpStatus: 200,
  ms: 42,
  bytesIn: 1000,
  bytesOut: 2000,
  meetingId: "MTG-1",
  engine: "local",
  items: 3,
  llmMs: 40000,
};

test("logger writes a parseable JSON line containing all entry fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mom-logs-"));
  const log = createRequestLogger(dir);
  log(FULL_ENTRY);
  const text = await readFile(join(dir, "server.jsonl"), "utf8");
  const lines = text.trim().split("\n");
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.deepEqual(parsed, FULL_ENTRY);
});

test("logger appends one line per call", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mom-logs-"));
  const log = createRequestLogger(dir);
  log({ ...FULL_ENTRY, requestId: "a" });
  log({ ...FULL_ENTRY, requestId: "b" });
  const text = await readFile(join(dir, "server.jsonl"), "utf8");
  const lines = text.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).requestId, "a");
  assert.equal(JSON.parse(lines[1]).requestId, "b");
});

test("logger creates a nested log dir that does not exist", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mom-logs-"));
  const nested = join(dir, "a", "b", "c");
  assert.equal(existsSync(nested), false);
  const log = createRequestLogger(nested);
  log({ ...FULL_ENTRY, requestId: "n" });
  const text = await readFile(join(nested, "server.jsonl"), "utf8");
  assert.equal(JSON.parse(text).requestId, "n");
});

test("logger never throws when the log dir cannot be created", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mom-logs-"));
  const file = join(dir, "blocker.txt");
  await writeFile(file, "not a directory");
  const log = createRequestLogger(join(file, "logs"));
  // two calls: the first fails dir creation, the second hits the same failure
  assert.doesNotThrow(() => {
    log(FULL_ENTRY);
    log({ ...FULL_ENTRY, requestId: "second" });
  });
});
