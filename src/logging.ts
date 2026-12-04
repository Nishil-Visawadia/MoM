// JSONL request logger for the HTTP server (server.ts).
//
// Every request the server handles appends ONE line to <logDir>/server.jsonl.
// The line is the audit trail for the host PC: who called what, with which
// meeting, how long it took, and what the outcome was.
//
// Design constraints:
// - appendFileSync (synchronous): the server is a single process; sync appends
//   guarantee that concurrent requests can never interleave partial lines, and
//   the line is durable before the handler returns.
// - NEVER throws: a logging failure (full disk, bad dir, permissions) must not
//   fail a request. Every fallible call is wrapped; the logger swallows errors.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** One line of server.jsonl — the audit record for a single HTTP request. */
export interface RequestLogEntry {
  ts: string; // ISO-8601 timestamp of when the request finished
  requestId: string; // uuid (or the ERP's inbound X-Request-Id, when sent)
  ip: string; // the calling machine's address (cf-connecting-ip through the tunnel)
  method: string; // "GET" | "POST" | ...
  path: string; // the request path as received
  httpStatus: number; // the HTTP status that was sent back
  ms: number; // wall-clock time handling the request
  bytesIn: number; // request body length in bytes (0 for GET)
  bytesOut: number; // response body length in bytes
  meetingId?: string; // present for /api/v1/minutes requests
  engine?: string; // "local" | "extractive" (minutes requests)
  items?: number; // number of agenda rows processed (minutes requests)
  llmMs?: number; // time spent inside the LLM engine (local engine only)
  error?: string; // error code (e.g. "LLM_UNAVAILABLE") when the request failed
}

/**
 * Build a logger that appends entries to <logDir>/server.jsonl.
 * The directory (and any missing parents) is created lazily on the first
 * write. The returned function never throws, no matter what goes wrong.
 */
export function createRequestLogger(logDir: string): (entry: RequestLogEntry) => void {
  const file = join(logDir, "server.jsonl");
  // The directory may not exist yet; mkdirSync is cheap and idempotent.
  // It may also be impossible (bad path, permissions) — cache the first
  // failure so we don't retry the syscall on every request.
  let dirReady = false;
  let dirFailed = false;
  return (entry: RequestLogEntry) => {
    try {
      if (!dirReady && !dirFailed) {
        try {
          mkdirSync(logDir, { recursive: true });
          dirReady = true;
        } catch {
          dirFailed = true;
          return; // logging is best-effort: drop the entry, never throw
        }
      }
      if (dirFailed) return;
      appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
    } catch {
      // Disk full, permissions, whatever: a logging failure must not fail the
      // request being logged. Swallow.
    }
  };
}
