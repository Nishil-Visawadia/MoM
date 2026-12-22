import { test } from "node:test";
import assert from "node:assert/strict";
import { keywordsFor, retrieveTranscriptPassages, sliceTranscript } from "../src/slice.ts";
import type { Cue } from "../src/types.ts";

function cuesOf(texts: string[]): Cue[] {
  return texts.map((text, i) => ({ index: i + 1, start: i * 10, end: i * 10 + 9, text }));
}

test("keywordsFor keeps distinctive tokens, drops stopwords", () => {
  assert.deepEqual(keywordsFor("GDPI (APG)"), ["gdpi", "apg"]);
  assert.deepEqual(keywordsFor("Attendance of Faculties during year end"), [
    "attendance",
    "faculties",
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


test("multi-passage retrieval finds the same agenda topic in separate parts of the transcript", () => {
  const cues = cuesOf([
    "The Harvard cost study was introduced for review.",
    "The team compared the cost assumptions and methodology.",
    "The Alumni Insights session was next on the agenda.",
    "Alumni shared their progress with students.",
    "The classroom incident review began.",
    "Returning to the Harvard study, revised costing assumptions were reviewed.",
    "The Harvard analysis needs one more comparison before it is finalised.",
    "The Language Lab was the next item.",
    "The language lab will use digital tools for communication practice.",
  ]);
  const passages = retrieveTranscriptPassages(cues, "Harvard Cost Study Meeting", {}, [
    "Harvard Cost Study Meeting",
    "Alumni Insights",
    "Unwanted Events in Class",
    "Language Lab",
  ]);
  assert.ok(passages.length >= 2, "both non-contiguous discussions should be retrieved");
  const retrievedText = passages.map((p) => cues.slice(p.start, p.end).map((x) => x.text).join(" ")).join(" ");
  assert.match(retrievedText, /introduced for review/i);
  assert.match(retrievedText, /revised costing assumptions/i);
  assert.doesNotMatch(retrievedText, /Alumni Insights session/i, "the intervening agenda should not be copied");
  assert.doesNotMatch(retrievedText, /Language Lab was the next item/i, "the following agenda should not be copied");
});

test("multi-passage retrieval recognises common agenda wording variants", () => {
  const cues = cuesOf([
    "The graduation ceremony for the outgoing batch was announced, and 606 students registered.",
    "The date will be coordinated with the academic office.",
    "The placement report was presented.",
  ]);
  const passages = retrieveTranscriptPassages(cues, "Upcoming Convocation 2026 batch 2024-2026");
  assert.ok(passages.length > 0, "graduation wording should match a convocation agenda");
  assert.match(cues.slice(passages[0].start, passages[0].end).map((x) => x.text).join(" "), /graduation ceremony/i);
});

test("multi-passage retrieval returns no evidence for a genuinely unrelated agenda", () => {
  const cues = cuesOf([
    "The language laboratory was discussed.",
    "Faculty members reviewed the placement report.",
  ]);
  assert.deepEqual(retrieveTranscriptPassages(cues, "Zebra Migration Project"), []);
});


test("Other Agenda is retrieved only when an explicit closing marker exists", () => {
  const cues = cuesOf([
    "The placement update was completed.",
    "Any other business before we close?",
    "A faculty member raised one additional point about the timetable.",
    "The meeting was adjourned.",
  ]);
  const passages = retrieveTranscriptPassages(cues, "Other Agenda");
  assert.equal(passages.length, 1);
  assert.match(cues.slice(passages[0].start, passages[0].end).map((x) => x.text).join(" "), /Any other business/i);
  assert.deepEqual(retrieveTranscriptPassages(cuesOf(["The placement update was completed."]), "Other Agenda"), []);
});


test("multi-passage retrieval accepts distinctive short programme acronyms", () => {
  const cues = cuesOf([
    "The GDPI process and external panel requirements were reviewed.",
    "Panel owners will be identified before the next cycle.",
  ]);
  const passages = retrieveTranscriptPassages(cues, "GDPI (APG)");
  assert.ok(passages.length > 0, "GDPI must count as a distinctive agenda keyword");
});


test("Other Agenda captures substantive remarks after the meeting explicitly closes", () => {
  const cues = cuesOf([
    "The final scheduled agenda item was completed.",
    "That's all. Thank you very much.",
    "The WeBiz team and people who received the email should stay back for a short interaction.",
    "Knowledge sharing and plan coverage were mentioned for the next meeting.",
  ]);
  const passages = retrieveTranscriptPassages(cues, "Other Agenda");
  assert.equal(passages.length, 1);
  const text = cues.slice(passages[0].start, passages[0].end).map((x) => x.text).join(" ");
  assert.match(text, /stay back for a short interaction/i);
  assert.match(text, /knowledge sharing/i);
});
