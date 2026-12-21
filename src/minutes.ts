// The minutes API contract, independent of HTTP.
//
// Two request handlers over the shared extraction path (extractMeeting in
// index.ts):
//   handleMinutesV1 — the production v1 envelope the ERP calls:
//     in  { meetingId, meetingDate, transcript, agenda, … }
//     out  { status, requestId, meetingId, meetingDate, engine, model,
//            generatedAt, processingTimeMs, summary, agenda, minutesDoc }
//   The response includes the rendered minutes document (minutesDoc, HTML) by
//   default; includeMinutesDoc: false in the request omits it.
//   handleExtract   — the legacy flat endpoint (pre-v1), kept for compatibility.
//
// Both are pure with respect to sockets: validation errors are ApiError (an
// HTTP status + a stable machine-readable code), everything else is the
// pipeline's own Error. The HTTP layer (server.ts) translates ApiError to a
// response; it knows nothing about agenda shapes or the envelope.
import { randomUUID } from "node:crypto";
import { parseTranscript } from "./vtt.ts";
import { extractMeeting, type Config } from "./index.ts";
import { renderMinutesDoc } from "./render/minutes.ts";
import { csvToObjects, isAgendaCsv, repairMojibake } from "./csv.ts";
import { NOT_DEFINED } from "./postprocess.ts";
import type { AgendaResult, MeetingResult } from "./types.ts";

/**
 * Engine timing rides out-of-band (a Symbol key JSON.stringify ignores) so the
 * HTTP response stays exactly the documented envelope; the handler reads it
 * for the request log line.
 */
export const LLM_MS: unique symbol = Symbol("llmMs");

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
  /** the rendered minutes document (HTML); included unless the request set includeMinutesDoc: false */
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
 * Normalize the `agenda` input to row objects. Accepted shapes:
 *  - an array of ERP row objects (the CSV shape: { id, agenda_head, ... }),
 *  - an array of title strings,
 *  - a JSON array string of either,
 *  - raw CSV text (the ERP export; the header row becomes the object keys),
 *  - one title per line.
 * This is the single agenda parser: both endpoints go through it.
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

/** Parse an uploaded agenda into title strings: the shared normalizer, pointed back. */
export function parseAgenda(agendaRaw: unknown): string[] {
  return normalizeAgenda(agendaRaw).map((r) => pointerOfRow(r)).filter((p) => p !== "");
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
  // The rendered minutes doc is part of the response by default — the ERP keeps it
  // alongside the filled rows (HTML, house style; save as <name>.doc). An explicit
  // includeMinutesDoc: false opts out.
  if (b.includeMinutesDoc !== false) out.minutesDoc = renderMinutesDoc(result);
  if (result.engine === "local") (out as Record<symbol, number | undefined>)[LLM_MS] = engineMs;
  return out;
}

// ---------------------------------------------------------------------------
// Legacy endpoint (pre-v1): flat { vtt, agenda, engine, model, endpoint } in,
// { result, minutesDoc } out. Kept unchanged for existing clients.
// ---------------------------------------------------------------------------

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
