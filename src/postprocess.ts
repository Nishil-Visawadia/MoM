// Normalize and validate extraction results; enforce the "Not defined" contract and an
// anti-hallucination guard on the responsibility name.
import type { AgendaResult, MeetingResult } from "./types.ts";

export const NOT_DEFINED = "Not defined";

function norm(v: string | undefined): string {
  const s = (v ?? "").replace(/\s+/g, " ").trim();
  return s || NOT_DEFINED;
}

function normResponsibility(v: string | undefined): string {
  let s = (v ?? "").replace(/\s+/g, " ").trim();
  s = s
    .replace(/^responsibility\s*(?:is|has been)?\s*(?:given\s*)?(?:assigned\s*)?(?:to)?\s*:?\s*/i, "")
    .replace(/^(?:assigned to|action|owner|to)\s*:?\s*/i, "")
    .trim();
  if (!s || /^not defined$/i.test(s)) return NOT_DEFINED;
  return s;
}

export function normalizeAgenda(r: AgendaResult): AgendaResult {
  return {
    ...r,
    discussion: norm(r.discussion),
    decision: norm(r.decision),
    responsibility: normResponsibility(r.responsibility),
  };
}

/**
 * If a responsibility name was asserted but no substantive part of it appears in the
 * transcript, distrust it and downgrade to "Not defined". Harmless for the extractive
 * engine (its names come from the transcript) but important for generative engines.
 */
export function responsibilityGuard(result: AgendaResult, transcriptText: string): AgendaResult {
  if (result.responsibility === NOT_DEFINED) return result;
  const lower = transcriptText.toLowerCase();
  const name = result.responsibility
    .toLowerCase()
    .replace(/\b(drs?|mrs?|prof)\.?\b/g, "")
    .trim();
  const tokens = name.split(/\s+/).filter((t) => t.length >= 3);
  const present = tokens.some((t) => lower.includes(t));
  return present ? result : { ...result, responsibility: NOT_DEFINED };
}

export function postprocessMeeting(m: MeetingResult, transcriptText: string): MeetingResult {
  return { ...m, agenda: m.agenda.map((a) => responsibilityGuard(normalizeAgenda(a), transcriptText)) };
}
