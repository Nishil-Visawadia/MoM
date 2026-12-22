// Map each agenda pointer to a span of the transcript, using keyword evidence.
//
// Strategy (no model): for each agenda, score every sliding window of cues by the
// fraction of the agenda's keywords present; the window with the strongest evidence is the
// agenda's "peak". Peaks are ordered by position and spans are carved with Voronoi midpoints
// between adjacent peaks. This stays robust when the spoken order differs from the agenda
// order. An agenda whose best window is below `minFound` is marked not-found.
import type { Cue } from "./types.ts";
import { tokenize, STOPWORDS } from "./text.ts";

export interface SliceOpts {
  /** below this best-window coverage the agenda is considered not-found (default 0.3) */
  minFound?: number;
  /** number of cues in the evidence window (default 4) */
  window?: number;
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

/** Distive keyword tokens for an agenda title, in order, deduped. */
export function keywordsFor(title: string): string[] {
  const generic = new Set(["upcoming", "meeting", "batch", "year", "update", "updates", "new", "other", "agenda"]);
  const toks = tokenize(title).filter(
    (w) => w.length >= 2 && !/^\\d+$/.test(w) && !STOPWORDS.has(w) && !generic.has(w),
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
      // Long ERP titles often contain dates, initials and programme codes.
      // Requiring 40% of every token makes genuine agenda items impossible to
      // locate. For long titles require at least two meaningful keyword hits;
      // short titles retain the configured ratio to avoid weak matches.
      found: pk.peakScore >= Math.min(minFound, 2 / Math.max(1, keywordsFor(pk.pointer).length)),
      peakCue: pk.peakCue,
      peakScore: pk.peakScore,
    };
  }
  return spans;
}
