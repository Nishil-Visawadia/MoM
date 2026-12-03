// Local LLM extraction engine (tier 2). One call per meeting: send the full transcript and
// the ordered agenda list, get back a JSON array with one {pointer, discussion, decision,
// responsibility} per agenda item. Works with any OpenAI-compatible /chat/completions
// endpoint (Ollama, llama.cpp server, LM Studio, vLLM).
import type { AgendaResult, ExtractionEngine, Transcript } from "../types.ts";
import { toTranscriptText } from "../vtt.ts";
import { NOT_DEFINED } from "../postprocess.ts";

export interface LocalOpts {
  /** e.g. http://192.168.1.16:11434/v1 */
  endpoint: string;
  /** e.g. qwen2.5:7b-instruct */
  model: string;
  /** optional bearer token — sent as Authorization to the model server (e.g. OLLAMA_API_KEY) */
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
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
  '- "decision": any decision, recommendation, or outcome that was stated; otherwise the string "Not defined".',
  '- "responsibility": the single person explicitly named as the owner (e.g. "Responsibility is given to X", "assigned to X", "X will handle this"). If several people are mentioned doing different sub-tasks, return only the one named as the overall owner. If no single owner is named, "Not defined". Never return a list of several people or a task description here.',
  '- If an agenda item is not discussed in the transcript, set discussion, decision, and responsibility all to "Not defined".',
  '- The "pointer" value must exactly match the agenda pointer given.',
].join("\n");

function userPrompt(pointers: string[], transcriptText: string): string {
  const list = pointers.map((p, i) => `${i + 1}. ${p}`).join("\n");
  return `AGENDA POINTERS (in order):\n${list}\n\nTRANSCRIPT:\n${transcriptText}`;
}

function normPtr(p: string): string {
  return p.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function strField(v: unknown): string {
  return typeof v === "string" && v.trim() ? v.trim() : NOT_DEFINED;
}

function nd(pointer: string, error: string): AgendaResult {
  return { pointer, discussion: NOT_DEFINED, decision: NOT_DEFINED, responsibility: NOT_DEFINED, located: true, error };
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
    const url = this.opts.endpoint.replace(/\/+$/, "") + "/chat/completions";
    const doFetch = this.opts.fetchImpl ?? ((u: string, i?: unknown) => fetch(u, i as RequestInit));
    // One controller for both limits: the per-request timeout AND the caller's abort
    // (e.g. the HTTP client going away) — an aborted client must not orphan the LLM call.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 300000);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort);
    try {
      // Bearer auth for the model server: only sent when configured (Ollama
      // enforces OLLAMA_API_KEY once set; other servers accept it optionally).
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.opts.apiKey) headers["Authorization"] = `Bearer ${this.opts.apiKey}`;
      const res = (await doFetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.opts.model,
          temperature: this.opts.temperature ?? 0,
          max_tokens: this.opts.maxTokens ?? 8192,
          stream: true,
          messages: [
            { role: "system", content: SYSTEM },
            { role: "user", content: userPrompt(agenda, text) },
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
        return agenda.map((p) => nd(p, `HTTP ${res.status}: ${body.slice(0, 160)}`));
      }
      const content = await this.readContent(res);
      if (!content.trim()) {
        return agenda.map((p) => nd(p, "empty or non-string model content"));
      }
      return parseArray(content, agenda);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return agenda.map((p) => nd(p, `request failed: ${msg}`));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
