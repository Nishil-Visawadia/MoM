// Non-LLM extraction engine: slices the transcript per agenda, then uses
// frequency-based extractive summary + decision-marker + responsibility heuristics.
// This is the zero-model baseline (tier 1) and also the comparison baseline.
import type { AgendaResult, Cue, ExtractionEngine, Transcript } from "../types.ts";
import { sliceTranscript, type SliceOpts } from "../slice.ts";
import { contentWords } from "../text.ts";
import { NOT_DEFINED } from "../postprocess.ts";

const DECISION_RE =
  /\b(decided|decision|decisions|agreed|recommend(?:ed|s)?|recommendation\w*|approv(?:ed|al|e|ed)|finalis(?:e|ed|ation)|finaliz(?:ed|ation)|must be|has to be|needs? to be|need to be|to be (finali\w+|identif\w+|declared|submitted|approved|completed|done|shared|sent|ensured)|will be (finali\w+|identif\w+|submitted|approved|shared|done|ensured)|was advised|advised (not|to)|shall be|is to be|action point|to be taken up|to be ensured)\b/i;

const NAME = String.raw`((?:Dr\.|Mr\.|Mrs\.|Ms\.|Prof\.)?\s*[A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3})`;
const HONORIFIC = String.raw`\b(?:Dr\.|Mr\.|Mrs\.|Ms\.|Prof\.)\s*`;

interface Unit {
  index: number;
  text: string;
}

/** Frequency-based extractive summary: top-K cues by normalized content-word frequency. */
function summarize(units: Unit[], maxCues: number): string {
  const freq = new Map<string, number>();
  for (const u of units) for (const w of contentWords(u.text)) freq.set(w, (freq.get(w) ?? 0) + 1);
  const scored = units.map((u) => {
    const cw = contentWords(u.text);
    const sum = cw.reduce((a, w) => a + (freq.get(w) ?? 0), 0);
    return { u, score: cw.length ? sum / Math.sqrt(cw.length) : 0 };
  });
  const top = [...scored].sort((a, b) => b.score - a.score).slice(0, maxCues);
  return top
    .map((x) => x.u)
    .sort((a, b) => a.index - b.index)
    .map((u) => u.text)
    .join(" ")
    .trim();
}

function extractDecisions(units: Unit[]): string {
  const hits = units.filter((u) => DECISION_RE.test(u.text)).map((u) => u.text);
  return hits.length ? hits.join(" ").trim() : NOT_DEFINED;
}

function looksLikeName(s: string): boolean {
  const words = s.trim().split(/\s+/).filter(Boolean);
  return (
    words.length >= 1 &&
    words.length <= 4 &&
    words.every((w) => /^[A-Z][A-Za-z.'-]+$/.test(w)) &&
    s.length <= 40
  );
}

function cleanName(s: string): string {
  return s.replace(/\s+/g, " ").trim().replace(/[.,;:]+$/, "");
}

function extractResponsibility(units: Unit[]): string {
  const full = units.map((u) => u.text).join(" ");
  // Strong signal: "given to / assigned to / allocated to / delegated to <Name>".
  let m = full.match(new RegExp(String.raw`(?:given|assigned|allocated|delegated)\s+to\s+` + NAME, "i"));
  if (m && looksLikeName(m[1])) return cleanName(m[1]);
  // Fallback: an honorific + name inside a responsibility-ish unit.
  for (const u of units) {
    if (!/responsib|action|owner|assigned|delegat|handle|look into|given to/i.test(u.text)) continue;
    m = u.text.match(new RegExp(HONORIFIC + String.raw`([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,2})`, "i"));
    if (m && looksLikeName(m[0])) return cleanName(m[0]);
  }
  return NOT_DEFINED;
}

function extractOne(cues: Cue[], span: { pointer: string; start: number; end: number; found: boolean }, opts: ExtractiveOpts): AgendaResult {
  const spanStartSec = cues[span.start] ? cues[span.start].start : undefined;
  const endIdx = Math.max(span.start, span.end - 1);
  const spanEndSec = cues[endIdx] ? cues[endIdx].end : undefined;
  if (!span.found) {
    return {
      pointer: span.pointer,
      discussion: NOT_DEFINED,
      decision: NOT_DEFINED,
      responsibility: NOT_DEFINED,
      located: false,
      spanStartSec: undefined,
      spanEndSec: undefined,
    };
  }
  const units: Unit[] = cues.slice(span.start, span.end).map((c) => ({ index: c.index, text: c.text }));
  return {
    pointer: span.pointer,
    discussion: summarize(units, opts.discussionMaxCues ?? 4) || NOT_DEFINED,
    decision: extractDecisions(units),
    responsibility: extractResponsibility(units),
    located: true,
    spanStartSec,
    spanEndSec,
  };
}

export interface ExtractiveOpts extends SliceOpts {
  discussionMaxCues?: number;
}

export class ExtractiveEngine implements ExtractionEngine {
  name = "extractive";
  private opts: ExtractiveOpts;
  constructor(opts: ExtractiveOpts = {}) {
    this.opts = opts;
  }
  extract(transcript: Transcript, agenda: string[]): AgendaResult[] {
    const spans = sliceTranscript(transcript.cues, agenda, this.opts);
    return agenda.map((t, i) => extractOne(transcript.cues, spans[i], this.opts));
  }
}
