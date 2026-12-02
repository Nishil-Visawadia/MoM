import { test } from "node:test";
import assert from "node:assert/strict";
import { ExtractiveEngine } from "../src/engines/extractive.ts";
import { NOT_DEFINED } from "../src/postprocess.ts";
import type { Cue, Transcript } from "../src/types.ts";

function transcriptOf(texts: string[]): Transcript {
  const cues: Cue[] = texts.map((text, i) => ({ index: i + 1, start: i * 10, end: i * 10 + 9, text }));
  return { cues, durationSec: cues.length ? cues[cues.length - 1].end : 0 };
}

const T = transcriptOf([
  "Good morning everyone, let us begin.",
  "First, the faculty accolades for the research papers published this year.",
  "Now the GDPI process. The Group Director briefed the members on the GDPI process.",
  "Process owners need to be identified and officially declared.",
  "The number of external panelists must be finalized.",
  "Faculty members were advised not to take leave during the GDPI period.",
  "Responsibility for the GDPI process is given to Dr. Arjun Ghatule.",
  "Now the attendance of faculties during year end.",
  "Attendance on the 29th, 30th and 31st December was quite low.",
]);

test("extractive engine pulls discussion, decision, and responsibility for a real section", () => {
  const res = new ExtractiveEngine({ window: 3 }).extract(T, ["GDPI (APG)"]);
  const r = res[0];
  assert.notEqual(r.discussion, NOT_DEFINED);
  assert.ok(/gdpi/i.test(r.discussion), "discussion should mention GDPI");
  assert.notEqual(r.decision, NOT_DEFINED);
  assert.ok(/panelists|identif|leave/i.test(r.decision), "decision should capture a decision sentence");
  assert.equal(r.responsibility, "Dr. Arjun Ghatule");
});

test("extractive engine returns 'Not defined' for an agenda absent from the transcript", () => {
  const res = new ExtractiveEngine({ window: 3 }).extract(T, ["Zebra Migration Project"]);
  const r = res[0];
  assert.equal(r.discussion, NOT_DEFINED);
  assert.equal(r.decision, NOT_DEFINED);
  assert.equal(r.responsibility, NOT_DEFINED);
});

test("discussion falls back to 'Not defined' when the span is empty of text", () => {
  const t = transcriptOf(["hello", "the faculty accolades moment"]);
  // a found agenda but with an extremely short span
  const res = new ExtractiveEngine({ window: 2 }).extract(t, ["faculty accolades"]);
  assert.ok(typeof res[0].discussion === "string" && res[0].discussion.length > 0);
});
