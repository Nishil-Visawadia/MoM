// Score an engine's MeetingResult against the gold minutes.
//
// Caveat: with only two meetings and a *narrative* gold, these are smoke metrics, not a
// benchmark. The most informative one is responsibilityMatchRate (the gold assigns named
// owners); the Jaccard figures are coarse alignment proxies, not quality scores.
import type { AgendaResult } from "../src/types.ts";
import type { GoldSection } from "./gold.ts";
import { contentWords } from "../src/text.ts";
import { NOT_DEFINED } from "../src/postprocess.ts";

export interface ItemScore {
  pointer: string;
  located: boolean;
  goldResponsibility: string;
  extractedResponsibility: string;
  responsibilityMatch: boolean;
  decisionJaccard: number | null;
  discussionJaccard: number | null;
}

export interface MeetingScore {
  meetingDate: string;
  engine: string;
  items: ItemScore[];
  locatedRate: number;
  responsibilityMatchRate: number;
  /** of the items where the gold assigns an owner, how many were matched (recall on assigned). */
  responsibilityAssignedCount: number;
  responsibilityAssignedMatch: number;
  avgDecisionJaccard: number | null;
  avgDiscussionJaccard: number | null;
}

function jaccard(a: string, b: string): number {
  const sa = new Set(contentWords(a));
  const sb = new Set(contentWords(b));
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  return inter / (sa.size + sb.size - inter);
}

function normName(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/\b(drs?|mrs?|prof)\.?\b/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function responsibilityMatch(gold: string, extracted: string): boolean {
  if (!gold) return extracted === NOT_DEFINED;
  const g = normName(gold);
  const e = new Set(normName(extracted));
  return g.some((t) => t.length >= 4 && e.has(t));
}

export function scoreMeeting(
  meetingDate: string,
  engine: string,
  results: AgendaResult[],
  gold: GoldSection[],
): MeetingScore {
  const items: ItemScore[] = results.map((r, i) => {
    const g = gold[i];
    return {
      pointer: r.pointer,
      located: r.located ?? r.spanStartSec !== undefined,
      goldResponsibility: g?.responsibility ?? "",
      extractedResponsibility: r.responsibility,
      responsibilityMatch: g ? responsibilityMatch(g.responsibility, r.responsibility) : false,
      decisionJaccard: g?.decisionText ? jaccard(r.decision, g.decisionText) : null,
      discussionJaccard: g ? jaccard(r.discussion, g.text) : null,
    };
  });
  const n = items.length;
  const rate = (pred: (x: ItemScore) => boolean) => (n ? items.filter(pred).length / n : 0);
  const avg = (vals: (number | null)[]) => {
    const v = vals.filter((x): x is number => x !== null);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  const assigned = items.filter((x) => x.goldResponsibility);
  return {
    meetingDate,
    engine,
    items,
    locatedRate: rate((x) => x.located),
    responsibilityMatchRate: rate((x) => x.responsibilityMatch),
    responsibilityAssignedCount: assigned.length,
    responsibilityAssignedMatch: assigned.filter((x) => x.responsibilityMatch).length,
    avgDecisionJaccard: avg(items.map((x) => x.decisionJaccard)),
    avgDiscussionJaccard: avg(items.map((x) => x.discussionJaccard)),
  };
}
