// Zero-dependency web server for the MoM extractor.
//   node server.ts            ->  http://localhost:8000
//
// Routes:
//   GET  /                 the upload page (web/index.html)
//   GET  /healthz          liveness probe -> { "status": "ok" }
//   POST /api/v1/minutes   the versioned JSON API used by the upstream (ERP) software:
//                          send { meetingDate?, transcript, agenda, engine?, model?, endpoint? },
//                          get the same agenda rows back with Discussions/Decision/Responsibility
//                          filled in, plus a house-style minutes document.
//   POST /api/extract      the original unversioned endpoint (kept for compatibility).
//
// The endpoint runs the exact same extraction path as the CLI (extractive or local engine).
// No npm dependencies.
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseTranscript } from "./src/vtt.ts";
import { extractMeeting, type Config } from "./src/index.ts";
import { renderMinutesDoc } from "./src/render/minutes.ts";
import { csvToObjects, isAgendaCsv, repairMojibake } from "./src/csv.ts";
import type { AgendaResult, MeetingResult } from "./src/types.ts";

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

export interface MinutesV1Response {
  status: "ok";
  meetingDate: string;
  engine: string;
  agenda: AgendaRow[];
  minutesDoc: string;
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
): Promise<MinutesV1Response> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(422, "VALIDATION_FAILED", "Request body must be a JSON object.");
  }
  const b = body as Record<string, unknown>;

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

  const meetingDate = typeof b.meetingDate === "string" ? b.meetingDate.trim() : "";
  const result = await extractMeeting(meetingDate, "uploaded-transcript.vtt", transcript, pointers, config, signal);
  return {
    status: "ok",
    meetingDate,
    engine: result.engine,
    agenda: rows.map((row, i) => fillAgendaRow(row, result.agenda[i])),
    minutesDoc: renderMinutesDoc(result),
  };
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

function sendError(res: ServerResponse, err: unknown): void {
  if (err instanceof ApiError) {
    const payload: Record<string, unknown> = {
      error: { code: err.code, message: err.message },
    };
    if (err.details?.length) payload.error.details = err.details;
    sendJson(res, err.status, payload);
    return;
  }
  console.error("unhandled server error:", err);
  sendJson(res, 500, { error: { code: "INTERNAL", message: "Internal server error." } });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c: Buffer) => {
      data += c;
      if (data.length > MAX_BODY_BYTES) {
        reject(new ApiError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds the 50 MB limit."));
        req.destroy();
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

async function parseJsonBody(req: IncomingMessage): Promise<unknown> {
  const data = await readBody(req);
  if (!data.trim()) return {};
  try {
    return JSON.parse(data);
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON.");
  }
}

export async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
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

    if (path === "/api/v1/minutes") {
      if (req.method !== "POST") {
        throw new ApiError(405, "METHOD_NOT_ALLOWED", "Use POST for /api/v1/minutes.");
      }
      const body = await parseJsonBody(req);
      // If the client goes away, abort the in-flight LLM call so it doesn't keep
      // generating (and blocking the model) for the caller who is no longer listening.
      const ac = new AbortController();
      const onClose = () => ac.abort();
      req.on("close", onClose);
      try {
        sendJson(res, 200, await handleMinutesV1(body, loadConfig(), ac.signal));
      } finally {
        req.off("close", onClose);
      }
      return;
    }

    if (path === "/api/extract") {
      if (req.method !== "POST") {
        throw new ApiError(405, "METHOD_NOT_ALLOWED", "Use POST for /api/extract.");
      }
      const body = (await parseJsonBody(req)) as ExtractRequest;
      try {
        sendJson(res, 200, await handleExtract(body, loadConfig()));
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    throw new ApiError(404, "NOT_FOUND", `No route for ${req.method} ${path}.`);
  } catch (err) {
    sendError(res, err);
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = parseInt(process.env.PORT ?? "8000", 10);
  createServer(handler).listen(port, () => {
    console.log(`MoM minutes page:  http://localhost:${port}`);
    console.log(`API: POST http://localhost:${port}/api/v1/minutes  (health: GET /healthz)`);
    console.log(`config: ${join(ROOT, "config.json")}  (engine/model can be overridden in the page)`);
  });
}
