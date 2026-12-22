// Local LLM extraction engine (tier 2). Two call shapes over any
// OpenAI-compatible /chat/completions endpoint (Ollama, llama.cpp, LM Studio, vLLM):
//   whole-meeting (default): one call with the full transcript + ordered agenda list,
//     response a JSON array with one {pointer, discussion, decision, responsibility} per item.
//   per-item (perItem: true): one call per agenda item over several independently
//     retrieved transcript passages, response a single JSON object. The retrieval budget
//     is bounded per item; the whole transcript is never sent as a fallback.
// reasoning_effort: "none" is always sent: on Ollama it maps to think:false, so a thinking
// model (qwen3) cannot spend minutes on a hidden reasoning trace; non-thinking models ignore it.
import type { AgendaResult, ExtractionEngine, Transcript } from "../types.ts";
import { toTranscriptText } from "../vtt.ts";
import { retrieveTranscriptPassages, type SliceOpts } from "../slice.ts";
import { NOT_DEFINED } from "../postprocess.ts";

export interface LocalOpts {
  /** e.g. http://127.0.0.1:11434/v1 */
  endpoint: string;
  /** e.g. qwen3.5:4b */
  model: string;
  /** optional bearer token for a separately configured authenticated model proxy */
  apiKey?: string;
  temperature?: number;
  /** completion budget, whole-meeting mode (default 8192) */
  maxTokens?: number;
  /** completion budget, per-item mode (default 768 — supports detailed discussions) */
  maxTokensItem?: number;
  /** per-request timeout; in per-item mode, per call (default 300000) */
  timeoutMs?: number;
  /** one call per agenda item over its transcript span (recommended for CPU hosts) */
  perItem?: boolean;
  /** transcript retrieval tuning for per-item mode */
  slice?: SliceOpts;
  /** hard character budget across all retrieved passages for one agenda item (default 9000) */
  maxPassageChars?: number;
  /** dependency injection for tests */
  fetchImpl?: (input: string, init?: unknown) => Promise<unknown>;
}

const SYSTEM = [
  "You produce structured meeting minutes from a transcript.",
  "You are given a transcript and an ordered list of agenda pointers.",
  "Return ONLY a JSON array, one object per agenda pointer, in the same order. Each object has exactly these string keys:",
  '  "pointer", "discussion", "decision", "responsibility"',
  "Rules:",
  "- Use only the transcript; do not invent names, decisions, or details that are not stated.",
  '- "discussion": a 1-3 sentence summary of what was discussed for that agenda item.',
  '- "decision": only an outcome explicitly approved, agreed, confirmed, finalized, or resolved; a proposal or recommendation alone is not a decision.',
  '- "responsibility": the single person explicitly named as the owner (e.g. "Responsibility is given to X", "assigned to X", "X will handle this"). If several people are mentioned doing different sub-tasks, return only the one named as the overall owner. If no single owner is named, "Not defined". Never return a list of several people or a task description here.',
  '- If an agenda item is not discussed in the transcript, set discussion, decision, and responsibility all to "Not defined".',
  '- The only placeholder is the exact string "Not defined". Never write "undefined", "null", "N/A", "-", or an empty string.',
  '- The "pointer" value must exactly match the agenda pointer given.',
].join("\n");

/** Per-item prompt: short enough that a 4-8B model keeps every rule in attention, with two
 *  few-shot examples (one with a decision+owner, one "Not defined") to fix the field habits. */
const SYSTEM_ITEM = [
  "You fill three fields of faculty meeting minutes from several retrieved transcript passages for one agenda item.",
  "",
  'Output exactly one JSON object and nothing else — no markdown, no code fences, no text before or after: {"discussion": "...", "decision": "...", "responsibility": "..."}',
  "",
  "Rules:",
  "- Use only the supplied transcript excerpts. Never invent names, dates, decisions, or details.",
  '- "discussion": provide as many concise, information-rich bullet points as the evidence supports (typically 3-6; never invent details to reach a count). Encode them as newline-separated "- " lines inside the JSON string. Preserve concrete facts: dates, times, numbers, names, options considered, reasons, proposals, constraints, and follow-up actions. Do not compress a detailed discussion into a generic sentence.',
  '- "decision": include an outcome that was explicitly decided, confirmed, or stated as the adopted plan, including definite dates/times and agreed next steps. Phrases such as "we will", "is scheduled", "will be held", or "we plan to do this as of now" can indicate a decision when stated as the current course of action. Do NOT upgrade a suggestion, proposal, recommendation, or tentative option into a decision unless acceptance is clear. If only possibilities are discussed, return "Not defined".',
  "- \"responsibility\": name the person or team explicitly leading, coordinating, or assigned to a follow-up. Accept clear wording such as \"is leading\", \"taking charge\", \"will coordinate\", \"has been asked to\", or \"please look into\", but do not infer ownership from an agenda heading or from who happens to speak. Never invent a name.",
  "- The input may contain multiple non-contiguous transcript excerpts. Use relevant evidence from ALL excerpts, but include ONLY material about the named agenda item.",
  "- Do not write generic meeting-wide summaries or borrow decisions/owners from another topic. If an excerpt is unrelated, ignore it.",
  '- If none of the supplied excerpts clearly discuss this agenda item, set all three fields to "Not defined".',
  '- The only placeholder is the exact string "Not defined". Never write "undefined", "null", "N/A", "-", or an empty string.',
  "",
  "Examples —",
  "Agenda: PGDM Advisory Board Meeting",
  "Passage: Vandana Panwar will send the invitation letters to the board members by Friday. The meeting will be held on 15th March.",
  'Output: {"discussion": "The scheduling of the PGDM Advisory Board meeting was discussed.", "decision": "The meeting will be held on 15th March and invitations will be issued.", "responsibility": "Vandana Panwar"}',
  "Agenda: Rural - Academic and Advisory Board Meeting",
  "Passage: The committee discussed the syllabus revisions for the rural programme. The points will be reviewed in the next meeting.",
  'Output: {"discussion": "Syllabus revisions for the rural programme were discussed and will be reviewed at the next meeting.", "decision": "Not defined", "responsibility": "Not defined"}',
].join("\n");

function userPrompt(pointers: string[], transcriptText: string): string {
  const list = pointers.map((p, i) => `${i + 1}. ${p}`).join("\n");
  return `AGENDA POINTERS (in order):\n${list}\n\nTRANSCRIPT:\n${transcriptText}`;
}

function userPromptItem(pointer: string, passage: string): string {
  return `AGENDA ITEM: ${pointer}\n\nTRANSCRIPT PASSAGE:\n${passage}`;
}

function normPtr(p: string): string {
  return p.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function strField(v: unknown): string {
  return typeof v === "string" && v.trim() ? v.trim() : NOT_DEFINED;
}

function nd(pointer: string, error: string, located = true): AgendaResult {
  return { pointer, discussion: NOT_DEFINED, decision: NOT_DEFINED, responsibility: NOT_DEFINED, located, error };
}

/** Keep a passage bounded. Long spans retain their beginning and ending with an explicit gap marker. */
function boundedPassage(cues: { text: string }[], budgetChars: number): string {
  const lines = cues.map((c) => c.text.trim()).filter(Boolean);
  const full = lines.join("\n");
  if (full.length <= budgetChars) return full;
  const marker = "\n[...middle of this agenda discussion omitted to fit the context limit...]\n";
  const available = Math.max(200, budgetChars - marker.length);
  const head = Math.ceil(available * 0.6);
  const tail = available - head;
  return full.slice(0, head).trimEnd() + marker + full.slice(-tail).trimStart();
}

function responsibilitySupported(name: string, passage: string): boolean {
  if (name === NOT_DEFINED) return true;
  const tokens = name.toLowerCase()
    .replace(/\b(drs?|mrs?|professor|prof)\.?\b/g, "")
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3);
  const lower = passage.toLowerCase();
  // At least one distinctive part of the name and explicit ownership language
  // must occur in this agenda's own evidence, not elsewhere in the meeting.
  const namePresent = tokens.length > 0 && tokens.some((token) => lower.includes(token));
  const assignmentPresent = /\b(responsibility|responsible|assigned|owner)\b|\bwill\s+(?:lead|handle|coordinate|organise|organize|arrange|take|send|prepare|manage|conduct)\b|\b(?:is|are|was|were)\s+(?:leading|coordinating|managing|organising|organizing|handling)\b|\b(?:taking charge|in charge|led by|anchored by|organized by|organised by|asked to|please look into|should initiate|take forward|look after)\b|\bto be handled by\b/i.test(passage);
  return namePresent && assignmentPresent;
}

function isServiceFailure(err: unknown): boolean {
  const message = msg(err).toLowerCase();
  return /http 5\d\d|fetch failed|econnrefused|econnreset|networkerror|timed? ?out|aborted|socket hang up/.test(message);
}

function parseArray(content: string, pointers: string[]): AgendaResult[] {
  let s = content.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf("[");
  const end = s.lastIndexOf("]");
  let arr: unknown = null;
  if (start !== -1 && end > start) {
    try {
      arr = JSON.parse(s.slice(start, end + 1));
    } catch {
      arr = null;
    }
  }
  if (!Array.isArray(arr)) {
    return pointers.map((p) => nd(p, "model response was not a JSON array"));
  }
  const byNorm = new Map<string, Record<string, unknown>>();
  for (const el of arr) {
    if (el && typeof el === "object") {
      const po = el as Record<string, unknown>;
      const key = normPtr(typeof po.pointer === "string" ? po.pointer : "");
      if (key) byNorm.set(key, po);
    }
  }
  return pointers.map((p, i) => {
    const obj =
      byNorm.get(normPtr(p)) ??
      (arr[i] && typeof arr[i] === "object" ? (arr[i] as Record<string, unknown>) : null);
    return {
      pointer: p,
      discussion: strField(obj?.discussion),
      decision: strField(obj?.decision),
      responsibility: strField(obj?.responsibility),
      located: true,
    };
  });
}

/** One JSON object (per-item mode). Tolerates a single-element array and code fences. */
function parseObject(content: string): Record<string, unknown> | null {
  let s = content.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const v: unknown = JSON.parse(s.slice(start, end + 1));
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    if (Array.isArray(v) && v[0] && typeof v[0] === "object") return v[0] as Record<string, unknown>;
  } catch {
    /* not JSON — null */
  }
  return null;
}

export class LocalEngine implements ExtractionEngine {
  name = "local";
  private opts: LocalOpts;
  constructor(opts: LocalOpts) {
    this.opts = opts;
  }

  /** Accumulate the model's content from an OpenAI-compatible chat response.
   *  Prefers the SSE stream (stream: true — response headers arrive immediately, so a
   *  long generation cannot trip the client's headers timeout); falls back to a single
   *  non-streamed JSON body when no readable stream is available (e.g. injected test fakes). */
  private async readContent(
    res: {
      body?: { getReader?: () => ReadableStreamDefaultReader<Uint8Array> } | null;
      json(): Promise<unknown>;
    },
  ): Promise<string> {
    const reader = res.body?.getReader?.();
    if (!reader) {
      const json = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
      const content = json?.choices?.[0]?.message?.content;
      return typeof content === "string" ? content : "";
    }
    let content = "";
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue; // skip SSE comments/keep-alives
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
          const j = JSON.parse(payload) as {
            choices?: { delta?: { content?: unknown }; message?: { content?: unknown } }[];
          };
          const delta = j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.message?.content;
          if (typeof delta === "string") content += delta;
        } catch {
          /* partial line — wait for more */
        }
      }
    }
    return content;
  }

  async extract(transcript: Transcript, agenda: string[], signal?: AbortSignal): Promise<AgendaResult[]> {
    const text = toTranscriptText(transcript.cues);
    if (this.opts.perItem) return this.extractPerItem(transcript, agenda, signal);
    try {
      const content = await this.chat(SYSTEM, userPrompt(agenda, text), this.opts.maxTokens ?? 8192, signal);
      return parseArray(content, agenda);
    } catch (err) {
      return agenda.map((p) => nd(p, `request failed: ${msg(err)}`));
    }
  }

  /** Per-item mode: sequential calls over bounded agenda-specific spans. Unmatched items
   *  are skipped rather than sent the full transcript, to avoid cross-topic contamination. */
  private async extractPerItem(
    transcript: Transcript,
    agenda: string[],
    signal?: AbortSignal,
  ): Promise<AgendaResult[]> {
    // 384 tokens was truncating detailed agenda discussions. Enforce a 768-token
    // floor while still allowing callers to request a larger completion budget.
    const maxTokens = Math.max(768, this.opts.maxTokensItem ?? 768);
    const maxPassageChars = Math.max(1000, this.opts.maxPassageChars ?? 9000);
    const out: AgendaResult[] = [];
    for (let i = 0; i < agenda.length; i++) {
      // Search the complete transcript independently for this agenda item. Multiple
      // non-contiguous passages are allowed; no agenda item can steal another item's
      // Voronoi span or become empty merely because two keyword peaks overlap.
      const passages = retrieveTranscriptPassages(transcript.cues, agenda[i], this.opts.slice, agenda);
      if (!passages.length) {
        out.push(nd(
          agenda[i],
          "No sufficiently relevant transcript passage was found after searching the full transcript; no model call was made.",
          false,
        ));
        continue;
      }

      const perPassageBudget = Math.max(500, Math.floor(maxPassageChars / passages.length));
      const passage = passages.map((item, index) => {
        const selected = transcript.cues.slice(item.start, item.end);
        const startSec = selected[0]?.start;
        const endSec = selected[selected.length - 1]?.end;
        const stamp = (sec: number | undefined) => sec === undefined ? "unknown" :
          `${Math.floor(sec / 60).toString().padStart(2, "0")}:${Math.floor(sec % 60).toString().padStart(2, "0")}`;
        return `[Relevant transcript excerpt ${index + 1}; ${stamp(startSec)}-${stamp(endSec)}; retrieval score ${item.score.toFixed(2)}]\n${boundedPassage(selected, perPassageBudget)}`;
      }).join("\n\n");
      if (!passage.trim()) {
        out.push(nd(agenda[i], "The retrieved transcript passages were empty.", false));
        continue;
      }

      const spanStartSec = transcript.cues[passages[0].start]?.start;
      const spanEndSec = transcript.cues[passages[passages.length - 1].end - 1]?.end;
      try {
        const content = await this.chat(SYSTEM_ITEM, userPromptItem(agenda[i], passage), maxTokens, signal);
        const obj = parseObject(content);
        if (!obj) {
          out.push(nd(agenda[i], "model response was not a JSON object"));
          continue;
        }
        out.push({
          pointer: agenda[i],
          discussion: strField(obj.discussion),
          decision: strField(obj.decision),
          responsibility: responsibilitySupported(strField(obj.responsibility), passage)
            ? strField(obj.responsibility)
            : NOT_DEFINED,
          located: true,
          spanStartSec,
          spanEndSec,
        });
      } catch (err) {
        const error = `request failed: ${msg(err)}`;
        out.push(nd(agenda[i], error));
        // A dead/restarting model (especially after OOM) will fail every later
        // request too. Stop immediately instead of hammering it 10+ more times.
        if (isServiceFailure(err)) {
          for (let j = i + 1; j < agenda.length; j++) {
            out.push(nd(agenda[j], `not attempted because the model service failed: ${msg(err)}`));
          }
          break;
        }
      }
    }
    return out;
  }

  /** One chat/completions call: stream the content back. Throws on HTTP/parse-level
   *  failure; the caller decides how that degrades (per-item: that one row only). */
  private async chat(system: string, user: string, maxTokens: number, signal?: AbortSignal): Promise<string> {
    const url = this.opts.endpoint.replace(/\/+$/, "") + "/chat/completions";
    const doFetch = this.opts.fetchImpl ?? ((u: string, i?: unknown) => fetch(u, i as RequestInit));
    // One controller for both limits: the per-request timeout AND the caller's abort
    // (e.g. the HTTP client going away) — an aborted client must not orphan the LLM call.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 300000);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort);
    try {
      // Bearer auth is for a separately configured authenticated proxy. Standard
      // Ollama does not provide native API-key authentication.
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.opts.apiKey) headers["Authorization"] = `Bearer ${this.opts.apiKey}`;
      const res = (await doFetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.opts.model,
          temperature: this.opts.temperature ?? 0,
          max_tokens: maxTokens,
          stream: true,
          // Ollama maps "none" to think:false — a thinking model (qwen3) must not spend
          // minutes on a hidden reasoning trace; non-thinking models ignore the field.
          reasoning_effort: "none",
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
        signal: controller.signal,
      })) as {
        ok: boolean;
        status: number;
        text(): Promise<string>;
        body?: { getReader?: () => ReadableStreamDefaultReader<Uint8Array> } | null;
        json(): Promise<unknown>;
      };

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status}: ${body.slice(0, 160)}`);
      }
      const content = await this.readContent(res);
      if (!content.trim()) throw new Error("empty or non-string model content");
      return content;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
