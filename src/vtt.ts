// WebVTT parsing. These transcripts are exported by a meeting recorder:
//   WEBVTT
//   <blank>
//   <n>
//   HH:MM:SS.mmm --> HH:MM:SS.mmm
//   <Speaker>: <text...>          (speaker prefix is optional)
//   <more text lines...>
//   <blank>
import type { Cue, Transcript } from "./types.ts";

const TIMING =
  /^(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{3}\s*-->\s*(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{3}/;
// A leading "Speaker: " — a short label (room or person) followed by a colon and space.
const SPEAKER = /^([A-Za-z0-9][A-Za-z0-9 .&'-]{1,40}):\s/;

/** Parse "HH:MM:SS.mmm" (or "MM:SS.mmm") into seconds. */
export function parseTimestamp(ts: string): number {
  const parts = ts.replace(",", ".").trim().split(":").map(Number);
  let h = 0,
    m = 0,
    s = 0;
  if (parts.length === 3) [h, m, s] = parts;
  else if (parts.length === 2) [m, s] = parts;
  else [s] = parts;
  return h * 3600 + m * 60 + s;
}

/** Format seconds as MM:SS or H:MM:SS for diagnostics. */
export function formatTs(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const p = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

/** Parse a WebVTT string into cues. Tolerates missing cue numbers and multi-line text. */
export function parseVtt(raw: string): Cue[] {
  const lines = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const cues: Cue[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trimEnd();
    const m = line.match(TIMING);
    if (!m) {
      i++;
      continue;
    }
    const [rawStart, rawEnd] = m[0].split("-->");
    const start = parseTimestamp(rawStart);
    const end = parseTimestamp(rawEnd);
    i++;
    const textLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== "") {
      textLines.push(lines[i].trim());
      i++;
    }
    const joined = textLines.join(" ").trim();
    let speaker: string | undefined;
    let text = joined;
    const sm = joined.match(SPEAKER);
    if (sm) {
      speaker = sm[1].trim();
      text = joined.slice(sm[0].length).trim();
    }
    if (text.length > 0) {
      cues.push({ index: cues.length + 1, start, end, speaker, text });
    }
  }
  return cues;
}

/** Build a Transcript from raw VTT text. */
export function parseTranscript(raw: string): Transcript {
  const cues = parseVtt(raw);
  const durationSec = cues.length ? cues[cues.length - 1].end : 0;
  return { cues, durationSec };
}

/** Concatenated plain transcript text (one line per cue). */
export function toTranscriptText(cues: Cue[]): string {
  return cues.map((c) => c.text).join("\n");
}
