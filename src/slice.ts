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
  convocation: ["graduation", "students registered", "parents registered", "convocation date", "registration"],
  certificate: ["certification"],
  shirdi: ["shiridi", "sherdi", "shirley", "shidi", "sherdiand"],
  alumni: ["alumnus", "alumna", "graduates"],
  ebiz: ["ebusiness", "e business", "e biz"],
  pgpm: ["pgdm"],
  ai: ["artificial intelligence"],
  literacy: ["awareness", "ai training", "digital literacy"],
  research: ["research work", "scholarly work"],
  round: ["roundtable", "round table"],
  table: ["roundtable", "round table"],
  industry: ["corporate", "industry dignitaries", "industry partners"],
  ideathon: ["ideation", "innovation challenge", "idea competition", "competition"],
  webiz: ["webizfest", "we biz", "we biz fest"],
  fest: ["webizfest", "festival"],
  avsar: ["we avsar", "avsar"],
  blood: ["blood donation", "donor camp"],
  donation: ["donor camp", "blood camp"],
  camp: ["blood donation camp"],
  skill: ["vocational", "skill development", "skills university"],
  university: ["higher education", "skills university"],
  language: ["lsrw", "language proficiency", "communication skills"],
  lab: ["language laboratory"],
  cost: ["costing", "expenditure", "expense"],
  study: [],
  unwanted: ["incident", "misconduct", "disciplinary", "complaint", "complained", "altercation", "misbehaving", "red flags", "student concerns"],
  events: ["incident", "misconduct", "complaint", "complained", "altercation", "misbehaving", "red flags"],
  class: ["classroom", "classroom incident", "classroom behaviour", "classroom behavior", "student behaviour", "student behavior"],
  sensitization: ["student concerns", "student complaints", "red flags", "classroom", "student behaviour", "student behavior"],
  gen: ["students", "young generation", "classroom"],
  faculties: ["faculty members", "teaching staff"],
  birthday: ["birth anniversary", "birthday celebration"],
  welcome: ["joining", "joined", "onboarding", "new colleague", "new member", "member of our family", "family"],
  joinee: ["joiner", "joining", "joined", "new colleague", "new member", "member of our family", "family"],
  accolades: ["award", "awards", "recognition", "achievement", "publication", "patent"],
  thought: ["thought leadership", "expert video", "leadership video"],
  leadership: ["thought leadership", "expert video"],
  videos: ["video"],
  scholarship: ["scholarships", "funding", "grant"],
  bamberg: ["banglog", "bangburg", "bamburg", "university of banglog", "university of bangburg"],
  jesal: ["jisel", "jaisal"],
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

interface RetrievalProfile {
  primary: string[];
  aliases: string[];
  owners: string[];
  acronyms: Set<string>;
}

function retrievalProfile(title: string): RetrievalProfile {
  const clean = title
    .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, " ")
    .replace(/\b20\d{2}\b/g, " ");
  const parts = clean.split(/[()]/);
  const primary = keywordsFor(parts[0] ?? "");
  const acronyms = new Set(
    [...clean.matchAll(/\b[A-Z][A-Z0-9]{2,}\b/g)].map((match) => match[0].toLowerCase()),
  );

  // Keep programme identifiers such as PGPTM/PGPM, but do not turn presenter names
  // inside parentheses into topic keywords. Names are a separate, weaker evidence lane.
  for (const part of parts.slice(1)) {
    const ids = [...part.matchAll(/\b[A-Z][A-Z0-9]{2,}\b/g)].map((match) => match[0].toLowerCase());
    for (const id of ids) if (!primary.includes(id)) primary.push(id);
  }
  const ownerStop = new Set(["dr", "mr", "mrs", "ms", "prof", "professor", "sir", "maam", "ma'am"]);
  const owners = [...new Set(parts.slice(1).flatMap((part) => tokenize(part))
    .filter((word) => word.length >= 3 && !STOPWORDS.has(word) && !ownerStop.has(word) && !/^\d+$/.test(word)))];

  const weakAliases = new Set(["new", "faculty", "students", "student", "staff", "business", "school", "message", "recording", "team", "work"]);
  const aliases = new Set<string>();
  for (const term of primary) {
    for (const alias of TERM_ALIASES[term] ?? []) {
      for (const token of tokenize(alias)) {
        const duplicatesCore = primary.some((core) => core === token || (core.length >= 5 && token.length >= 5 && editDistanceAtMostOne(core, token)));
        if (token.length >= 3 && !STOPWORDS.has(token) && !weakAliases.has(token) && !duplicatesCore) aliases.add(token);
      }
    }
  }
  return { primary, aliases: [...aliases], owners, acronyms };
}

const WEAK_SHORT_TERMS = new Set([
  "case", "team", "work", "year", "plan", "role", "view", "good", "need", "will",
  "from", "more", "they", "also", "with", "that", "then", "than", "when", "what",
  "have", "been", "were", "done", "make", "does", "can", "into", "over", "under",
  "one", "any", "all", "for", "new", "other", "item", "items",
]);

function matchesTerm(term: string, words: Set<string>): boolean {
  if (words.has(term)) return true;
  if (term.length < 5) return false;
  for (const word of words) if (editDistanceAtMostOne(term, word)) return true;
  return false;
}

function scoreWindow(text: string, profile: RetrievalProfile): {
  score: number;
  primaryMatched: string[];
  aliasMatched: string[];
  ownerMatched: string[];
} {
  const words = new Set(tokenize(text));
  const primaryMatched = profile.primary.filter((term) => matchesTerm(term, words));
  const aliasMatched = profile.aliases.filter((term) => matchesTerm(term, words));
  const ownerMatched = profile.owners.filter((term) => matchesTerm(term, words));
  const denominator = profile.primary.length + profile.aliases.length * 0.45 + profile.owners.length * 0.2;
  const numerator = primaryMatched.length + aliasMatched.length * 0.45 + ownerMatched.length * 0.2;
  return {
    score: denominator ? numerator / denominator : 0,
    primaryMatched,
    aliasMatched,
    ownerMatched,
  };
}

function hasEnoughEvidence(profile: RetrievalProfile, scored: ReturnType<typeof scoreWindow>): boolean {
  const primaryHits = scored.primaryMatched.length;
  const aliasHits = scored.aliasMatched.length;
  const ownerHits = scored.ownerMatched.length;
  const matched = new Set([...scored.primaryMatched, ...scored.aliasMatched, ...scored.ownerMatched]);
  if (profile.primary.length === 0) return false;

  // These headings contain a specific named anchor that must be present; otherwise
  // generic words such as "scholarship", "certificate", or "study" cause false matches.
  if (profile.primary.includes("bamberg")) {
    return (matched.has("banglog") || matched.has("bangburg") || matched.has("bamburg") ||
      ownerHits > 0) && primaryHits >= 1;
  }
  if (profile.primary.includes("shirdi")) {
    return matched.has("shirdi") || matched.has("shiridi") || matched.has("sherdi") ||
      matched.has("shirley") || matched.has("shidi") || matched.has("sherdiand")
      ? primaryHits >= 1 && ["certificate", "distribution", "ceremony", "pgptm"].some((term) => matched.has(term))
      : false;
  }
  if (profile.primary.includes("harvard")) return primaryHits >= 2;
  if (profile.primary.includes("convocation")) return (primaryHits >= 1 && aliasHits >= 1) || aliasHits >= 2;
  if (profile.primary.includes("literacy")) {
    return scored.primaryMatched.includes("literacy") || scored.aliasMatched.some((term) => term === "training" || term === "awareness");
  }
  if (profile.primary.includes("industry")) return primaryHits >= 1 && (aliasHits >= 1 || primaryHits >= 2);
  if (profile.primary.includes("accolades")) return primaryHits >= 2;
  if (profile.primary.includes("alumni") && profile.owners.includes("priya")) {
    return primaryHits >= 1 && ownerHits >= 1;
  }
  if (profile.primary.includes("sensitization")) {
    return ownerHits >= 1 && (primaryHits >= 1 || aliasHits >= 1);
  }
  if (profile.primary.every((term) => profile.acronyms.has(term))) return primaryHits >= 1;
  if (profile.primary.length === 1) return primaryHits >= 1 || aliasHits >= 2;
  if (primaryHits >= 2) return true;
  if (primaryHits >= 1 && (aliasHits >= 1 || ownerHits >= 1)) return true;
  if ((profile.primary.includes("welcome") || profile.primary.includes("joinee")) && aliasHits >= 2) return true;
  if (profile.primary.includes("unwanted") && aliasHits >= 2) return true;
  return false;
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
  agendaTitles: string[] = [],
): RetrievedPassage[] {
  if (!cues.length) return [];

  // "Other Agenda" is intentionally generic, so lexical title matching is impossible.
  // Only retrieve it when the transcript itself contains an explicit closing marker.
  if (/^\s*other\s+agenda\s*$/i.test(title)) {
    const markers = /\b(any other (?:business|agenda|points?|matter|items?)|other (?:business|points?|matters?|agenda)|additional (?:points?|items?)|miscellaneous|anything else)\b/i;
    const hits = cues.flatMap((cue, index) => markers.test(cue.text) ? [index] : []);
    if (hits.length) {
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

    // Some meetings close with a final unlisted follow-up instead of saying "other
    // business". Capture only substantive remarks after an explicit meeting-close cue.
    const closePattern = /\\b(that's all|that is all|that's it|that is it|this is the end|thank you very much|meeting is over)\\b/i;
    let closeIndex = -1;
    for (let i = 0; i < cues.length; i++) if (closePattern.test(cues[i].text)) closeIndex = i;
    if (closeIndex >= 0) {
      const tailStart = closeIndex + 1;
      const tail = cues.slice(tailStart);
      const hasSubstantiveTail = tail.some((cue) =>
        cue.text.trim().length >= 20 && !/^(?:okay|yes|yeah|thank you|thanks)[.!\\s]*$/i.test(cue.text.trim()),
      );
      if (hasSubstantiveTail) {
        return [{
          start: tailStart,
          end: cues.length,
          score: 1,
          matchedTerms: ["substantive post-meeting closing remarks"],
        }];
      }
    }
    return [];
  }

  const profile = retrievalProfile(title);
  if (!profile.primary.length) return [];
  const otherProfiles = agendaTitles
    .filter((agendaTitle) => agendaTitle !== title && !/^\s*other\s+agenda\s*$/i.test(agendaTitle))
    .map(retrievalProfile)
    .filter((other) => other.primary.length > 0);
  const transitionCue = /\b(other than that|next item|next, one more|another item|another thing|quickly close|let's quickly close|let us quickly close|that brings me to|moving on to the next|let's move to the next)\b/i;
  const isOtherAgendaAt = (start: number): boolean => {
    const currentText = cues[start]?.text ?? "";
    if (transitionCue.test(currentText)) return true;
    if (!otherProfiles.length) return false;
    return otherProfiles.some((other) => {
      const current = scoreWindow(currentText, other);
      if (hasEnoughEvidence(other, current)) return true;
      // A topic can start with an agenda-specific cue and complete its identifying
      // phrase in the next cue. Only look ahead when this cue already has an anchor,
      // so a later unrelated topic cannot truncate the current passage prematurely.
      const hasAnchor = current.primaryMatched.length + current.aliasMatched.length + current.ownerMatched.length > 0;
      if (!hasAnchor) return false;
      const nextText = cues.slice(start, Math.min(cues.length, start + 2)).map((cue) => cue.text).join(" ");
      return hasEnoughEvidence(other, scoreWindow(nextText, other));
    });
  };
  const windowSize = Math.min(cues.length, Math.max(3, opts.window ?? 3));
  const maxPassages = Math.max(1, Math.min(6, opts.maxPassages ?? 4));
  const candidates: RetrievedPassage[] = [];

  for (let start = 0; start < cues.length; start++) {
    const end = Math.min(cues.length, start + windowSize);
    const text = cues.slice(start, end).map((cue) => cue.text).join(" ");
    const scored = scoreWindow(text, profile);
    if (hasEnoughEvidence(profile, scored)) {
      candidates.push({
        start,
        end,
        score: scored.score,
        matchedTerms: [...scored.primaryMatched, ...scored.aliasMatched, ...scored.ownerMatched],
      });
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

  // Keep a bounded context window around evidence-bearing cues. This is important
  // because dates, quantities, explanations and action details often follow the topic cue.
  const expanded = selected
    .map((item) => {
      const hitCues: number[] = [];
      for (let i = item.start; i < item.end; i++) {
        const cueScore = scoreWindow(cues[i].text, profile);
        if (cueScore.primaryMatched.length + cueScore.aliasMatched.length + cueScore.ownerMatched.length > 0) {
          hitCues.push(i);
        }
      }
      const first = hitCues.length ? hitCues[0] : item.start;
      const last = hitCues.length ? hitCues[hitCues.length - 1] : item.end - 1;
      // Carry enough neighbouring cues to preserve dates, quantities and action
      // details, but stop before a clearly matched different agenda item begins.
      let end = Math.min(cues.length, last + 21);
      for (let next = last + 1; next < end; next++) {
        if (isOtherAgendaAt(next)) {
          end = next;
          break;
        }
      }
      const previousCue = first > 0 ? first - 1 : first;
      const start = previousCue !== first && isOtherAgendaAt(previousCue) ? first : previousCue;
      return {
        ...item,
        start,
        end: Math.max(first + 1, end),
      };
    })
    .sort((a, b) => a.start - b.start);
  const merged: RetrievedPassage[] = [];
  for (const item of expanded) {
    const previous = merged[merged.length - 1];
    if (previous && item.start <= previous.end) {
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
