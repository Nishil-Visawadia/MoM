// Zero-dependency web server for the MoM extractor.
//   node server.ts            ->  http://localhost:8000   (PORT=… to change)
//
// Routes:
//   GET  /                 the manual-upload page (web/index.html)
//   GET  /healthz          liveness probe -> { "status": "ok" }
//   GET  /readyz           readiness probe (pings the LLM when the local engine is configured)
//   GET  /swagger.json     the OpenAPI 3 spec (docs/openapi.json) — public
//   GET  /api/docs         the Scalar API reference (web/scalar.html) — public
//   GET  /logs             the observability page (web/logs.html) — request log + endpoints
//   GET  /api/logs         the recent request log as JSON (key-gated when requireApiKey is on)
//   POST /api/v1/minutes   the production JSON API the upstream (ERP) software calls:
//                          send { meetingId, meetingDate, transcript, agenda, … },
//                          get the same agenda rows back with Discussions/Decision/
//                          Responsibility filled in (production envelope; the minutes
//                          doc is opt-in via includeMinutesDoc, web page only).
//   POST /api/extract      the original unversioned endpoint (kept for compatibility).
//
// Production concerns: static X-API-Key auth (config.server — optional on the LAN,
// required through the tunnel), X-Request-Id tracing (inbound header respected),
// one JSON line per request in logs/server.jsonl (src/logging.ts), a 50 MB body cap,
// and 503 LLM_UNAVAILABLE when the model endpoint is down.
//
// The endpoint runs the exact same extraction path as the CLI (extractive or local engine).
// No npm dependencies.
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, join, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseTranscript } from "./src/vtt.ts";
import { extractMeeting, type Config } from "./src/index.ts";
import { renderMinutesDoc } from "./src/render/minutes.ts";
import { csvToObjects, isAgendaCsv, repairMojibake } from "./src/csv.ts";
import { NOT_DEFINED } from "./src/postprocess.ts";
import { createRequestLogger } from "./src/logging.ts";
import type { AgendaResult, MeetingResult } from "./src/types.ts";

/**
 * Engine timing rides out-of-band (a Symbol key JSON.stringify ignores) so the
 * HTTP response stays exactly the documented envelope; the handler reads it
 * for the request log line.
 */
export const LLM_MS: unique symbol = Symbol("llmMs");

const ROOT = dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 50 * 1024 * 1024;

function loadConfig(): Config {
  try {
    return JSON.parse(readFileSync(join(ROOT, "config.json"), "utf8"));
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** An error with an HTTP status and a stable machine-readable code. */
export class ApiError extends Error {
  status: number;
  code: string;
  details?: string[];
  constructor(status: number, code: string, message: string, details?: string[]) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Legacy endpoint (pre-v1): flat { vtt, agenda, engine, model, endpoint } in,
// { result, minutesDoc } out. Kept unchanged for existing clients.
// ---------------------------------------------------------------------------

/** Parse an uploaded agenda: a JSON array, or a string that is either JSON or one title/line. */
export function parseAgenda(agendaRaw: unknown): string[] {
  if (Array.isArray(agendaRaw)) return agendaRaw.map(String);
  if (typeof agendaRaw !== "string" || !agendaRaw.trim()) return [];
  const trimmed = agendaRaw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const p: unknown = JSON.parse(trimmed);
      if (Array.isArray(p)) return p.map(String);
    } catch {
      /* not JSON — fall through to line-splitting */
    }
  }
  return trimmed
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/^\d+\s*[.):]\s*/, ""))
    .filter(Boolean);
}

export interface ExtractRequest {
  vtt?: unknown;
  agenda?: unknown;
  engine?: unknown;
  model?: unknown;
  endpoint?: unknown;
  minutes?: unknown;
}

export interface ExtractResponse {
  result: MeetingResult;
  minutesDoc: string;
}

/** The shared server-side extraction path: validate input, run the engine, render the doc. */
export async function handleExtract(body: ExtractRequest, baseConfig: Config): Promise<ExtractResponse> {
  const vtt = typeof body.vtt === "string" ? body.vtt : "";
  if (!vtt.trim()) throw new Error("Transcript (VTT) is required.");
  const agenda = parseAgenda(body.agenda);
  if (agenda.length === 0) throw new Error("Agenda is required (a JSON array, or one title per line).");

  const config: Config = JSON.parse(JSON.stringify(baseConfig));
  if (body.engine) config.engine = String(body.engine);
  const local = (config.local ??= {});
  if (body.model) local.model = String(body.model);
  if (body.endpoint) local.endpoint = String(body.endpoint);

  const transcript = parseTranscript(vtt);
  const result = await extractMeeting("upload", "uploaded-transcript.vtt", transcript, agenda, config);
  return { result, minutesDoc: renderMinutesDoc(result) };
}

// ---------------------------------------------------------------------------
// v1 API: the ERP sends its agenda rows (id, agenda_head, Attachment, ...) and
// gets the same rows back with Discussions / Decision / Responsibility filled.
// ---------------------------------------------------------------------------

export type AgendaRow = Record<string, unknown>;

export interface MinutesSummary {
  total: number;
  withDiscussion: number;
  withDecision: number;
  withResponsibility: number;
}

export interface MinutesV1Response {
  status: "success";
  requestId: string;
  meetingId: string;
  meetingDate: string;
  engine: string;
  /** the effective local.model (config value or request override); null for extractive */
  model: string | null;
  generatedAt: string; // ISO-8601
  processingTimeMs: number;
  summary: MinutesSummary;
  agenda: AgendaRow[];
  /** present only when the request set includeMinutesDoc: true (web page) */
  minutesDoc?: string;
}

/** The column(s) that carry an agenda pointer, tried in order (case-insensitive). */
const POINTER_KEYS = ["agenda_head", "agenda head", "agendah", "agenda", "pointer", "title"];

function normalizeKey(k: string): string {
  return k.toLowerCase().replace(/[\s-]+/g, "_").replace(/_+/g, "_");
}

/** The agenda pointer of one row ("" when the row has no recognizable pointer field). */
export function pointerOfRow(row: AgendaRow): string {
  for (const [k, v] of Object.entries(row)) {
    if (!POINTER_KEYS.includes(normalizeKey(k))) continue;
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number") return String(v);
  }
  return "";
}

/**
 * Normalize the v1 `agenda` input to row objects. Accepted shapes:
 *  - an array of ERP row objects (the CSV shape: { id, agenda_head, ... }),
 *  - an array of title strings,
 *  - a JSON array string of either,
 *  - raw CSV text (the ERP export; the header row becomes the object keys),
 *  - one title per line.
 */
export function normalizeAgenda(agendaRaw: unknown): AgendaRow[] {
  let items: unknown[] | undefined;
  if (Array.isArray(agendaRaw)) {
    items = agendaRaw;
  } else if (typeof agendaRaw === "string") {
    const t = agendaRaw.trim();
    if (t.startsWith("[")) {
      try {
        const p: unknown = JSON.parse(t);
        if (Array.isArray(p)) items = p;
      } catch {
        /* not JSON — keep looking */
      }
    }
    if (!items && isAgendaCsv(t)) {
      items = csvToObjects(t).map((r) =>
        Object.fromEntries(Object.entries(r).map(([k, v]) => [k, repairMojibake(v)])),
      );
    }
    if (!items) {
      items = t
        .split(/\r?\n/)
        .map((s) => s.trim().replace(/^\d+\s*[.):]\s*/, ""))
        .filter(Boolean);
    }
  }
  if (!items) return [];

  const out: AgendaRow[] = [];
  for (const it of items) {
    if (typeof it === "string" && it.trim()) out.push({ agenda_head: it.trim() });
    else if (typeof it === "number") out.push({ agenda_head: String(it) });
    else if (it && typeof it === "object") {
      const obj: AgendaRow = { ...(it as AgendaRow) };
      for (const k of Object.keys(obj)) {
        if (typeof obj[k] === "string") obj[k] = repairMojibake(obj[k] as string);
      }
      out.push(obj);
    }
  }
  return out;
}

/** Fill one output row with the extracted fields, preserving every input key. */
export function fillAgendaRow(row: AgendaRow, a: AgendaResult): AgendaRow {
  const out: AgendaRow = { ...row };
  const fills: [string, string, string][] = [
    ["discussions", "Discussions", a.discussion],
    ["decision", "Decision", a.decision],
    ["responsibility", "Responsibility", a.responsibility],
  ];
  for (const [needle, canonical, value] of fills) {
    const key = Object.keys(out).find((k) => normalizeKey(k) === needle) ?? canonical;
    out[key] = value;
  }
  if (a.error) out["error"] = a.error;
  return out;
}

/** The v1 request handler: validate, run the shared extraction path, echo the filled rows. */
export async function handleMinutesV1(
  body: unknown,
  baseConfig: Config,
  signal?: AbortSignal,
  requestId: string = randomUUID(),
): Promise<MinutesV1Response> {
  const started = Date.now();
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(422, "VALIDATION_FAILED", "Request body must be a JSON object.");
  }
  const b = body as Record<string, unknown>;

  // Required ERP identity fields — the response echoes them so the ERP can
  // match the result to the meeting record it sent.
  const meetingId = typeof b.meetingId === "string" ? b.meetingId.trim() : "";
  const meetingDate = typeof b.meetingDate === "string" ? b.meetingDate.trim() : "";
  const missing: string[] = [];
  if (!meetingId) missing.push("meetingId is required (non-empty string)");
  if (!meetingDate) missing.push("meetingDate is required (non-empty string)");
  if (missing.length) {
    throw new ApiError(422, "VALIDATION_FAILED", "The request is missing required fields.", missing);
  }

  const vtt = typeof b.transcript === "string" ? b.transcript : "";
  if (!vtt.trim()) {
    throw new ApiError(422, "VALIDATION_FAILED", "'transcript' (the VTT text) is required.");
  }
  const transcript = parseTranscript(vtt);
  if (transcript.cues.length === 0) {
    throw new ApiError(422, "VALIDATION_FAILED", "No cues found in the transcript — is it valid VTT?");
  }

  const rows = normalizeAgenda(b.agenda);
  if (rows.length === 0) {
    throw new ApiError(
      422,
      "VALIDATION_FAILED",
      "'agenda' is required (ERP row objects, title strings, a JSON array, one title per line, or CSV text).",
    );
  }
  const pointers: string[] = [];
  const details: string[] = [];
  rows.forEach((r, i) => {
    const p = pointerOfRow(r);
    if (!p) details.push(`agenda[${i}] has no non-empty agenda_head/title`);
    pointers.push(p);
  });
  if (details.length) {
    throw new ApiError(422, "VALIDATION_FAILED", "Every agenda entry needs a non-empty agenda_head.", details);
  }

  const config: Config = JSON.parse(JSON.stringify(baseConfig));
  if (b.engine !== undefined) {
    const e = String(b.engine);
    if (e !== "local" && e !== "extractive") {
      throw new ApiError(422, "VALIDATION_FAILED", `Unknown engine "${e}" (use "local" or "extractive").`);
    }
    config.engine = e;
  }
  const local = (config.local ??= {});
  if (b.model) local.model = String(b.model);
  if (b.endpoint) local.endpoint = String(b.endpoint);

  const engineStart = Date.now();
  const result = await extractMeeting(meetingDate, "uploaded-transcript.vtt", transcript, pointers, config, signal);
  const engineMs = Date.now() - engineStart;

  // The local engine degrades per-row (Not defined + error) when the model call
  // fails. If EVERY row errored, the meeting was not processed at all: the LLM
  // is down, so report 503 instead of a 200 full of errors. Partial failures
  // stay 200 — the good rows are still usable.
  if (result.engine === "local" && result.agenda.length > 0 && result.agenda.every((a) => a.error)) {
    throw new ApiError(503, "LLM_UNAVAILABLE", "The local LLM endpoint did not return a usable result.");
  }

  const has = (v: string) => v.trim() !== NOT_DEFINED;
  const out: MinutesV1Response = {
    status: "success",
    requestId,
    meetingId,
    meetingDate,
    engine: result.engine,
    model: result.engine === "local" ? (config.local?.model ?? null) : null,
    generatedAt: new Date().toISOString(),
    processingTimeMs: Date.now() - started,
    summary: {
      total: result.agenda.length,
      withDiscussion: result.agenda.filter((a) => has(a.discussion)).length,
      withDecision: result.agenda.filter((a) => has(a.decision)).length,
      withResponsibility: result.agenda.filter((a) => has(a.responsibility)).length,
    },
    agenda: rows.map((row, i) => fillAgendaRow(row, result.agenda[i])),
  };
  // The minutes doc is a web-page convenience, not part of the ERP contract.
  if (b.includeMinutesDoc === true) out.minutesDoc = renderMinutesDoc(result);
  if (result.engine === "local") (out as Record<symbol, number | undefined>)[LLM_MS] = engineMs;
  return out;
}

// ---------------------------------------------------------------------------
// API-key auth
// ---------------------------------------------------------------------------

/**
 * Classify the caller's X-API-Key against the configured keys.
 *  "missing"  — no header at all (allowed when auth is not required: LAN mode)
 *  "invalid"  — a header was sent but is not one of the configured keys
 *               (ALWAYS rejected: a wrong key is a typo or an attacker,
 *                never a legitimate no-auth LAN call)
 *  "ok"       — the header matches one of config.server.apiKeys
 * Comparison is constant-time (timingSafeEqual) so the key can't be probed byte by byte.
 */
export function checkApiKey(req: IncomingMessage, config: Config): "ok" | "missing" | "invalid" {
  const header = req.headers["x-api-key"];
  const provided = Array.isArray(header) ? header[0] : header;
  if (provided === undefined || provided === "") return "missing";
  const keys = config.server?.apiKeys ?? [];
  const given = Buffer.from(provided, "utf8");
  for (const k of keys) {
    const expect = Buffer.from(k, "utf8");
    if (given.length === expect.length && timingSafeEqual(given, expect)) return "ok";
  }
  return "invalid";
}

/** /api/* paths that stay public even when requireApiKey is on (the docs). */
const PUBLIC_API_PATHS = ["/api/docs", "/swagger.json"];

/**
 * Ping the LLM's OpenAI-compatible /models endpoint (any 2xx = reachable).
 * This powers GET /readyz: readiness means "the model server is up", not
 * "a model is loaded" (loading is Ollama's job; /models answers while it loads).
 */
export async function checkLlmHealth(
  endpoint: string,
  timeoutMs = 2000,
): Promise<{ reachable: boolean; pingMs: number }> {
  const started = Date.now();
  const url = endpoint.replace(/\/+$/, "") + "/models";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "GET", signal: controller.signal });
    return { reachable: res.status >= 200 && res.status < 300, pingMs: Date.now() - started };
  } catch {
    return { reachable: false, pingMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

/** Where server.jsonl lives: config.server.logDir (absolute or repo-relative), else ./logs. */
function resolveLogDir(config: Config): string {
  const dir = config.server?.logDir ?? "logs";
  return isAbsolute(dir) ? dir : join(ROOT, dir);
}

/**
 * The client address for the audit log: the direct socket peer, with one
 * exception — when the peer is loopback the request arrived through the
 * Cloudflare tunnel on the same host, and `cf-connecting-ip` then carries the
 * real client's IP. From a non-loopback peer that header is spoofable, so it
 * is ignored and the peer is kept.
 */
export function clientIp(req: IncomingMessage): string {
  const peer = (req.socket as { remoteAddress?: string } | undefined)?.remoteAddress ?? "";
  if (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1") {
    const cf = req.headers["cf-connecting-ip"];
    const v = Array.isArray(cf) ? cf[0] : cf;
    if (typeof v === "string" && isPlausibleIp(v)) return v;
  }
  return peer;
}

function isPlausibleIp(v: string): boolean {
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(v)) return v.split(".").every((o) => Number(o) <= 255);
  return v.length <= 45 && /^([0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}$/.test(v);
}

/** The last `limit` parsed entries of <logDir>/server.jsonl (malformed lines skipped). */
export function readLogTail(logDir: string, limit: number): Record<string, unknown>[] {
  let text: string;
  try {
    text = readFileSync(join(logDir, "server.jsonl"), "utf8");
  } catch {
    return []; // no log file yet (or unreadable) — an empty history, not an error
  }
  const lines = text.split("\n").filter(Boolean);
  const out: Record<string, unknown>[] = [];
  for (let i = Math.max(0, lines.length - limit); i < lines.length; i++) {
    try {
      out.push(JSON.parse(lines[i]));
    } catch {
      /* a torn/truncated last line (logrotate copytruncate) is skipped */
    }
  }
  return out;
}

/** Every route, with a base URL, printed to the console at startup. */
export function routeBanner(port: number, lanIps: string[]): string {
  const host = lanIps[0] ?? "localhost";
  const base = `http://${host}:${port}`;
  const r = (method: string, path: string, note: string) =>
    `  ${method.padEnd(4)} ${base}${path}  — ${note}`;
  return [
    `MoM server — listening on all interfaces (any 192.168.*.* IP), port ${port}`,
    `Open endpoints (verify each from another machine on the network):`,
    r("GET", "/", "manual-upload page"),
    r("GET", "/healthz", "liveness probe"),
    r("GET", "/readyz", "readiness probe (pings the LLM)"),
    r("GET", "/logs", "observability page (request log + endpoints)"),
    r("GET", "/api/logs", "recent request log (JSON; ?limit=200)"),
    r("GET", "/swagger.json", "OpenAPI 3 spec"),
    r("GET", "/api/docs", "Scalar API reference"),
    r("POST", "/api/v1/minutes", "production minutes API (the ERP calls this)"),
    r("POST", "/api/extract", "legacy extract endpoint"),
    ...(lanIps.length > 1 ? [`(other LAN addresses: ${lanIps.slice(1).join(", ")})`] : []),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function sendJson(res: ServerResponse, status: number, obj: unknown): void {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** Every non-2xx body: { status: "error", requestId, meetingId?, error: { code, message, details? } }. */
function sendError(res: ServerResponse, err: unknown, requestId: string, meetingId?: string): void {
  const envelope = (code: string, message: string, details?: string[]): Record<string, unknown> => ({
    status: "error",
    requestId,
    ...(meetingId ? { meetingId } : {}),
    error: { code, message, ...(details?.length ? { details } : {}) },
  });
  if (err instanceof ApiError) {
    sendJson(res, err.status, envelope(err.code, err.message, err.details));
    return;
  }
  console.error("unhandled server error:", err);
  sendJson(res, 500, envelope("INTERNAL", "Internal server error."));
}

/** Read the request body, rejecting with 413 as soon as `limit` BYTES are exceeded.
 *  The count is on raw bytes (not decoded characters — multibyte UTF-8 would
 *  otherwise let several times the limit of memory through). */
export function readBody(req: IncomingMessage, limit: number = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new ApiError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds the ${Math.round(limit / 1024 / 1024)} MB limit.`));
        // Do NOT destroy the socket here: the handler writes the 413 response when
        // this rejection lands, and a destroy() (or destroySoon()) kills the socket
        // before the 413 is flushed — the client sees a reset with no 413. The
        // handler tears the socket down after the 413 has finished (see below), so
        // the uploader cannot keep streaming. We just stop collecting (bounded
        // memory) and discard the rest.
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function parseJsonBody(req: IncomingMessage, onBytes?: (n: number) => void): Promise<unknown> {
  const data = await readBody(req);
  onBytes?.(Buffer.byteLength(data, "utf8"));
  if (!data.trim()) return {};
  try {
    return JSON.parse(data);
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON.");
  }
}

export async function handler(req: IncomingMessage, res: ServerResponse, config: Config = loadConfig()): Promise<void> {
  const started = Date.now();
  const logRequest = createRequestLogger(resolveLogDir(config));

  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname.replace(/\/+$/, "") || "/";

  // Respect an inbound X-Request-Id (the ERP's own trace id) so the same id
  // flows through the response, the log line, and the ERP's logs; else coin one.
  const inRid = req.headers["x-request-id"];
  const firstRid = Array.isArray(inRid) ? inRid[0] : inRid;
  // Only a safe charset (alphanumerics, '.', '_', '-', ':') is honored — anything
  // else (newlines, spaces, unicode) would let a caller forge or inject lines in
  // the console/journal log, so it is dropped for a fresh uuid.
  const requestId =
    typeof firstRid === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(firstRid) ? firstRid : randomUUID();

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-API-Key, X-Request-Id");
  res.setHeader("X-Request-Id", requestId);

  // Per-request accounting for the JSONL audit line (one line per request,
  // written in `finally` so even errors and early returns are logged).
  let bytesIn = 0;
  let bytesOut = 0;
  let httpStatus = 500;
  let meetingId: string | undefined;
  let engine: string | undefined;
  let items: number | undefined;
  let llmMs: number | undefined;
  let errorCode: string | undefined;
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = ((status: number, ...rest: unknown[]) => {
    httpStatus = status;
    return origWriteHead(status, ...rest);
  }) as typeof res.writeHead;
  const origEnd = res.end.bind(res);
  res.end = ((chunk?: unknown, ...rest: unknown[]) => {
    if (typeof chunk === "string") bytesOut += chunk.length;
    else if (chunk instanceof Buffer) bytesOut += chunk.length;
    return origEnd(chunk as never, ...rest) as never;
  }) as typeof res.end;

  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // Auth gate: every /api/* route (except the public docs) checks X-API-Key.
    // A WRONG key is always 401 (it's a typo or an attack); a MISSING key is
    // only 401 when requireApiKey is on (tunnel exposure; the LAN stays open).
    if (path.startsWith("/api") && !PUBLIC_API_PATHS.includes(path)) {
      const verdict = checkApiKey(req, config);
      if (verdict === "invalid" || (verdict === "missing" && config.server?.requireApiKey)) {
        throw new ApiError(401, "UNAUTHORIZED", "A valid X-API-Key is required.");
      }
    }

    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
      const html = readFileSync(join(ROOT, "web", "index.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && path === "/healthz") {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    // Readiness: for the local engine, ping the LLM's /models (2 s timeout).
    // 503 not_ready is plain (not the error envelope) — probes expect their own shape.
    if (req.method === "GET" && path === "/readyz") {
      const eng = config.engine ?? "extractive";
      if (eng !== "local") {
        sendJson(res, 200, { status: "ready", engine: eng });
        return;
      }
      const endpoint = config.local?.endpoint ?? "";
      const llm = await checkLlmHealth(endpoint, 2000);
      if (!llm.reachable) {
        sendJson(res, 503, { status: "not_ready", reason: `LLM endpoint unreachable at ${endpoint}` });
        return;
      }
      sendJson(res, 200, { status: "ready", engine: eng, model: config.local?.model ?? null, llm });
      return;
    }

    // API docs: the machine-readable spec and the Scalar page. Both public —
    // documenting the API must not require a key.
    if (req.method === "GET" && path === "/swagger.json") {
      const spec = readFileSync(join(ROOT, "docs", "openapi.json"), "utf8");
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(spec);
      return;
    }

    if (req.method === "GET" && path === "/api/docs") {
      const html = readFileSync(join(ROOT, "web", "scalar.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    // Observability data endpoint: the recent audit lines as JSON. It is an
    // /api/* route, so it is key-gated whenever requireApiKey is on — the log
    // shows who hit what, and that must not be public through the tunnel.
    if (req.method === "GET" && path === "/api/logs") {
      const want = parseInt(url.searchParams.get("limit") ?? "200", 10);
      const limit = Math.min(Number.isFinite(want) ? want : 200, 1000);
      const entries = readLogTail(resolveLogDir(config), limit);
      sendJson(res, 200, { status: "ok", count: entries.length, entries });
      return;
    }

    if (req.method === "GET" && path === "/logs") {
      const html = readFileSync(join(ROOT, "web", "logs.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (path === "/api/v1/minutes") {
      if (req.method !== "POST") {
        throw new ApiError(405, "METHOD_NOT_ALLOWED", "Use POST for /api/v1/minutes.");
      }
      const body = await parseJsonBody(req, (n) => (bytesIn = n));
      if (body && typeof body === "object" && typeof (body as Record<string, unknown>).meetingId === "string") {
        meetingId = (body as Record<string, unknown>).meetingId as string;
      }
      // If the client goes away, abort the in-flight LLM call so it doesn't keep
      // generating (and blocking the model) for the caller who is no longer listening.
      const ac = new AbortController();
      const onClose = () => ac.abort();
      req.on("close", onClose);
      try {
        const payload = await handleMinutesV1(body, config, ac.signal, requestId);
        engine = payload.engine;
        items = payload.agenda.length;
        llmMs = (payload as unknown as Record<symbol, number | undefined>)[LLM_MS];
        sendJson(res, 200, payload);
      } finally {
        req.off("close", onClose);
      }
      return;
    }

    if (path === "/api/extract") {
      if (req.method !== "POST") {
        throw new ApiError(405, "METHOD_NOT_ALLOWED", "Use POST for /api/extract.");
      }
      const body = (await parseJsonBody(req, (n) => (bytesIn = n))) as ExtractRequest;
      try {
        sendJson(res, 200, await handleExtract(body, config));
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    throw new ApiError(404, "NOT_FOUND", `No route for ${req.method} ${path}.`);
  } catch (err) {
    if (err instanceof ApiError) errorCode = err.code;
    sendError(res, err, requestId, meetingId);
    if (err instanceof ApiError && err.code === "PAYLOAD_TOO_LARGE") {
      // The uploader is still sending an over-limit body. Let the 413 flush first
      // (res "finish" fires only after the response is written out), then tear the
      // socket down so the upload stops and the connection is not left half-open.
      res.on("finish", () => req.socket?.destroy());
    }
  } finally {
    // The audit line: one JSON entry per request, plus a plain line for the journal.
    const ms = Date.now() - started;
    logRequest({
      ts: new Date().toISOString(),
      requestId,
      ip: clientIp(req),
      method: req.method ?? "",
      path,
      httpStatus,
      ms,
      bytesIn,
      bytesOut,
      ...(meetingId ? { meetingId } : {}),
      ...(engine ? { engine } : {}),
      ...(items !== undefined ? { items } : {}),
      ...(llmMs !== undefined ? { llmMs } : {}),
      ...(errorCode ? { error: errorCode } : {}),
    });
    console.log(`${req.method} ${path} -> ${httpStatus} (${ms}ms, request ${requestId})`);
  }
}

/** The machine's non-internal IPv4 addresses, for the startup banner. */
export function lanAddresses(): string[] {
  const ifaces = networkInterfaces();
  const out: string[] = [];
  for (const list of Object.values(ifaces)) {
    for (const i of list ?? []) {
      if (i.family === "IPv4" && !i.internal) out.push(i.address);
    }
  }
  return [...new Set(out)];
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = parseInt(process.env.PORT ?? "8000", 10);
  // No host argument: bind all interfaces, so every 192.168.*.* machine on the
  // network can hit the endpoints (the host firewall still decides who gets in).
  createServer(handler).listen(port, () => {
    console.log(routeBanner(port, lanAddresses()));
    console.log(`config: ${join(ROOT, "config.json")}  (engine/model can be overridden in the page)`);
  });
}
