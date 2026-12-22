import { test } from "node:test";
import assert from "node:assert/strict";
import { keywordsFor, sliceTranscript } from "../src/slice.ts";
import type { Cue } from "../src/types.ts";

function cuesOf(texts: string[]): Cue[] {
  return texts.map((text, i) => ({ index: i + 1, start: i * 10, end: i * 10 + 9, text }));
}

test("keywordsFor keeps distinctive tokens, drops stopwords", () => {
  assert.deepEqual(keywordsFor("GDPI (APG)"), ["gdpi", "apg"]);
  assert.deepEqual(keywordsFor("Attendance of Faculties during year end"), [
    "attendance",
    "faculties",
    "year",
    "end",
  ]);
});

test("sliceTranscript finds ordered, found spans for distinct agendas", () => {
  const cues = cuesOf([
    "Welcome everyone to the meeting.",
    "Let's start with the faculty accolades.",
    "Faculty accolades for the research papers this year.",
    "A round of applause.",
    "Moving on to the next agenda.",
    "Now the GDPI process will be discussed.",
    "We must finalize the GDPI external panelists.",
    "Thank you for that update.",
    "Next item on the agenda.",
    "Please share your views.",
    "Let us look at the attendance of faculties during year end.",
    "Attendance on the 29th and 30th of December was quite low.",
  ]);
  const titles = ["Faculty Accolades", "GDPI (APG)", "Attendance of Faculties during year end"];
  const spans = sliceTranscript(cues, titles);

  assert.ok(spans.every((s) => s.found), "all three agendas should be found");
  const starts = spans.map((s) => s.start);
  assert.ok(starts[0] < starts[1] && starts[1] < starts[2], "spans should be ordered by position");
  // faculty accolades is discussed first; attendance is discussed last
  assert.ok(spans[0].peakCue < cues.length / 2, `accolades peak ${spans[0].peakCue} not in first half`);
  assert.ok(spans[2].peakCue > cues.length / 2, `attendance peak ${spans[2].peakCue} not in second half`);
});

test("sliceTranscript marks an absent agenda as not found", () => {
  const cues = cuesOf([
    "Welcome everyone.",
    "Let's discuss the faculty accolades and the research papers.",
  ]);
  const spans = sliceTranscript(cues, ["Zebra Migration Project"]);
  assert.equal(spans[0].found, false);
  assert.ok(spans[0].peakScore < 0.3);
});


test("sliceTranscript locates long ERP agenda titles without requiring 40 percent of date/code tokens", () => {
  const cues = cuesOf([
    "The certificate distribution ceremony for the PGPTM students was discussed.",
    "The date and venue will be confirmed by the programme team.",
    "The AI literacy survey is a separate agenda item.",
  ]);
  const spans = sliceTranscript(cues, [
    "Certificate Distribution Ceremony at Shirdi- (PGPTM)- Batch II (24/11/2026) RA",
  ], { minFound: 0.4, window: 3 });
  assert.equal(spans[0].found, true);
});
