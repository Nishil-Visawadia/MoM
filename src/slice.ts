// Transcript retrieval helpers for agenda-based meeting extraction.
//
// sliceTranscript is retained for the extractive baseline. The local LLM engine uses
// retrieveTranscriptPassages instead: each agenda item is searched independently across
// the complete transcript, so agenda order and another item's peak cannot create empty
// Voronoi spans or hide discussions that resume later.
import type { Cue } from "./types.ts";
import { tokenize, STOPWORDS } from "./text.ts";

export interface SliceOpts {
  /** below this best-window coverage the agenda is considered not-found (default 0.3) */
  minFound?: number;
  /** number of cues in the evidence window (default 4) */
  window?: number;
  /** maximum separate transcript passages retrieved for one agenda item (default 4) */
  maxPassages?: number;
}

export interface Span {
  pointer: string;
  /** first cue index (inclusive) */
  start: number;
  /** last cue index (exclusive) */
  end: number;
  found: boolean;
  peakCue: number;
  peakScore: number;
}

export interface RetrievedPassage {
  start: number;
  end: number;
  score: number;
  matchedTerms: string[];
}

/** Distinctive keyword tokens for an agenda title, in order, deduped. */
export function keywordsFor(title: string): string[] {
  const generic = new Set(["upcoming", "meeting", "batch", "year", "update", "updates", "new", "other", "agenda"]);
  const toks = tokenize(title).filter(
    (w) => w.length >= 2 && !/^\d+$/.test(w) && !STOPWORDS.has(w) && !generic.has(w),
  );
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of toks) {
    if (!seen.has(w)) {
      seen.add(w);
      out.push(w);
    }
  }
  return out;
}

function coverage(lowerText: string, kws: string[]): number {
  if (!kws.length) return 0;
  return kws.filter((k) => lowerText.includes(k)).length / kws.length;
}

/** Common speech/transcription variants for agenda terms; intentionally conservative. */
const TERM_ALIASES: Record<string, string[]> = {
  convocation: ["graduation", "degree ceremony", "graduating ceremony"],
  certificate: ["certification", "certificate ceremony", "distribution ceremony"],
  alumni: ["alumnus", "alumna", "former students", "graduates"],
  "ai": ["artificial intelligence"],
  literacy: ["awareness", "ai training", "digital literacy"],
  "case": ["case study", "case writing"],
  research: ["research work", "scholarly work"],
  "round": ["roundtable", "round table", "industry conference"],
  industry: ["corporate", "industry dignitaries", "industry partners"],
  ideathon: ["ideation", "innovation challenge", "idea competition"],
  "we": ["webiz", "we biz"],
  avsar: ["we avsar", "avsar"],
  "blood": ["blood donation", "donor camp"],
  donation: ["donor camp", "blood camp"],
  "skill": ["vocational", "skill development", "skills university"],
  university: ["higher education", "skills university"],
  "language": ["lsrw", "language proficiency", "communication skills"],
  lab: ["language lab", "language laboratory"],
  "harvard": ["hbs", "harvard business school"],
  cost: ["costing", "expenditure", "expense", "cost analysis"],
  study: ["analysis", "cost study"],
  unwanted: ["incident", "misconduct", "disciplinary", "classroom issue"],
  events: ["incident", "misconduct", "classroom issue"],
  class: ["classroom", "classroom incident", "classroom behaviour", "classroom behavior"],
  birthday: ["birth anniversary", "birthday celebration"],
  welcome: ["joining", "joined", "onboarding", "new colleague", "new faculty"],
  joinee: ["joiner", "joining", "joined", "new colleague", "new faculty"],
  accolades: ["award", "awards", "recognition", "achievement", "publication", "patent"],
  faculty: ["professor", "teaching staff", "academic staff"],
  "thought": ["thought leadership", "expert video", "leadership video"],
  leadership: ["thought leadership", "expert video"],
  videos: ["video", "recording", "recorded message"],
};

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 5) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  if (i < a.length || j < b.length) edits++;
  return edits <= 1;
}

function retrievalTerms(title: string): string[] {
  // Dates, batch numbers and punctuation add noise to lexical matching. Names remain,
  // because a speaker/owner name can be the strongest cue for a short agenda heading.
  const clean = title
    .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, " ")
    .replace(/\b20\d{2}\b/g, " ");
  const base = keywordsFor(clean);
  const expanded = new Set(base);
  for (const term of base) {
    for (const alias of TERM_ALIASES[term] ?? []) {
      for (const token of tokenize(alias)) {
        if (token.length >= 3 && !STOPWORDS.has(token)) expanded.add(token);
      }
    }
  }
  return [...expanded];
}

const WEAK_SHORT_TERMS = new Set([
  "case", "team", "work", "year", "plan", "role", "view", "good", "need", "will",
  "from", "more", "they", "also", "with", "that", "then", "than", "when", "what",
  "have", "been", "were", "done", "make", "does", "will", "can", "into", "over",
  "under", "one", "any", "all", "for", "new", "other", "item", "items",
]);

function isSubstantiveTerm(term: string): boolean {
  // Keep short programme/acronym tokens such as GDPI, APG, PGPM and EBIZ,
  // while preventing ordinary short words from becoming evidence on their own.
  return term.length >= 5 || (term.length >= 3 && !WEAK_SHORT_TERMS.has(term));
}

function scoreWindow(text: string, terms: string[]): { score: number; matchedTerms: string[] } {
  const words = new Set(tokenize(text));
  const matchedTerms: string[] = [];
  let possibleWeight = 0;
  let matchedWeight = 0;
  for (const term of terms) {
    // Very short terms such as "AI" are useful, but weak evidence on their own.
    const weight = term.length <= 2 ? 0.2 : term.length <= 4 ? 0.65 : 1;
    possibleWeight += weight;
    let matched = words.has(term);
    if (!matched && term.length >= 5) {
      for (const word of words) {
        if (editDistanceAtMostOne(term, word)) { matched = true; break; }
      }
    }
    if (matched) {
      matchedWeight += weight;
      matchedTerms.push(term);
    }
  }
  return {
    score: possibleWeight ? matchedWeight / possibleWeight : 0,
    matchedTerms,
  };
}

/**
 * Search the complete transcript independently for each agenda item and return several
 * high-evidence, non-duplicate windows. This restores coverage without sending the whole
 * transcript to the model or assigning unrelated sections by agenda order.
 */
export function retrieveTranscriptPassages(
  cues: Cue[],
  title: string,
  opts: SliceOpts = {},
): RetrievedPassage[] {
  if (!cues.length) return [];

  // "Other Agenda" is intentionally generic, so lexical title matching is impossible.
  // Only retrieve it when the transcript itself contains an explicit closing marker.
  if (/^\s*other\s+agenda\s*$/i.test(title)) {
    const markers = /\b(any other (?:business|agenda|points?|matter|items?)|other (?:business|points?|matters?|agenda)|additional (?:points?|items?)|miscellaneous|anything else)\b/i;
    const hits = cues.flatMap((cue, index) => markers.test(cue.text) ? [index] : []);
    const spans = hits
      .map((index) => ({
        start: Math.max(0, index - 1),
        end: Math.min(cues.length, index + 2),
        score: 1,
        matchedTerms: ["explicit other-agenda marker"],
      }))
      .sort((a, b) => a.start - b.start);
    const merged: RetrievedPassage[] = [];
    for (const span of spans) {
      const previous = merged[merged.length - 1];
      if (previous && span.start <= previous.end) previous.end = Math.max(previous.end, span.end);
      else merged.push(span);
    }
    return merged.slice(0, Math.max(1, Math.min(4, opts.maxPassages ?? 4)));
  }

  const terms = retrievalTerms(title);
  if (!terms.length) return [];
  const windowSize = Math.min(cues.length, Math.max(3, opts.window ?? 3));
  const maxPassages = Math.max(1, Math.min(6, opts.maxPassages ?? 4));
  const candidates: RetrievedPassage[] = [];

  for (let start = 0; start < cues.length; start++) {
    const end = Math.min(cues.length, start + windowSize);
    const text = cues.slice(start, end).map((cue) => cue.text).join(" ");
    const scored = scoreWindow(text, terms);
    // Require at least one substantive term. Generic/short words alone must not cause
    // a random passage to be attached to an agenda item.
    const substantiveHit = scored.matchedTerms.some(isSubstantiveTerm);
    const minimumScore = Math.min(0.08, 0.75 / Math.max(1, terms.length));
    if (substantiveHit && scored.score >= minimumScore) {
      candidates.push({ start, end, score: scored.score, matchedTerms: scored.matchedTerms });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.start - b.start);
  const selected: RetrievedPassage[] = [];
  for (const candidate of candidates) {
    const overlaps = selected.some((picked) => {
      const intersection = Math.max(0, Math.min(candidate.end, picked.end) - Math.max(candidate.start, picked.start));
      // Sliding windows that share even one cue are alternate views of the same
      // local evidence, not separate mentions of the agenda item.
      return intersection > 0;
    });
    if (!overlaps) selected.push(candidate);
    if (selected.length >= maxPassages) break;
  }

  // Trim and merge overlapping evidence excerpts. Do not pad them with neighbouring
  // cues: those often belong to the agenda item immediately before or after this one.
  const expanded = selected
    .map((item) => {
      // Trim sliding windows to the cues that actually contain agenda evidence.
      // This avoids attaching the next/previous agenda item just because it happened
      // to fall inside a fixed-size context window.
      const hitCues: number[] = [];
      for (let i = item.start; i < item.end; i++) {
        const cueScore = scoreWindow(cues[i].text, terms);
        if (cueScore.matchedTerms.some(isSubstantiveTerm)) hitCues.push(i);
      }
      return {
        ...item,
        start: hitCues.length ? hitCues[0] : item.start,
        end: hitCues.length ? hitCues[hitCues.length - 1] + 1 : item.end,
      };
    })
    .sort((a, b) => a.start - b.start);
  const merged: RetrievedPassage[] = [];
  for (const item of expanded) {
    const previous = merged[merged.length - 1];
    if (previous && item.start < previous.end) {
      previous.end = Math.max(previous.end, item.end);
      previous.score = Math.max(previous.score, item.score);
      previous.matchedTerms = [...new Set([...previous.matchedTerms, ...item.matchedTerms])];
    } else {
      merged.push({ ...item });
    }
  }
  return merged;
}

export function sliceTranscript(cues: Cue[], titles: string[], opts: SliceOpts = {}): Span[] {
  const minFound = opts.minFound ?? 0.3;
  const windowSize = opts.window ?? 3;
  const lower = cues.map((c) => c.text.toLowerCase());

  const peaks = titles.map((t) => {
    const kws = keywordsFor(t);
    let peakCue = 0;
    let peakScore = 0;
    for (let p = 0; p < cues.length; p++) {
      const win = lower.slice(p, p + windowSize).join(" ");
      const s = coverage(win, kws);
      if (s > peakScore) {
        peakScore = s;
        peakCue = p;
      }
    }
    return { pointer: t, peakCue, peakScore };
  });

  const order = peaks
    .map((pk, i) => ({ ...pk, i }))
    .sort((a, b) => a.peakCue - b.peakCue || a.i - b.i);
  const n = order.length;
  const spans: Span[] = new Array(titles.length);
  for (let k = 0; k < n; k++) {
    const pk = order[k];
    let start = 0;
    let end = cues.length;
    if (k > 0) start = Math.round((order[k - 1].peakCue + pk.peakCue) / 2);
    if (k < n - 1) end = Math.round((pk.peakCue + order[k + 1].peakCue) / 2);
    start = Math.max(0, Math.min(start, cues.length));
    end = Math.max(start, Math.min(end, cues.length));
    spans[pk.i] = {
      pointer: pk.pointer,
      start,
      end,
      found: pk.peakScore >= Math.min(minFound, 2 / Math.max(1, keywordsFor(pk.pointer).length)),
      peakCue: pk.peakCue,
      peakScore: pk.peakScore,
    };
  }
  return spans;
}
