import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeAgenda, responsibilityGuard, postprocessMeeting, NOT_DEFINED } from "../src/postprocess.ts";
import type { AgendaResult } from "../src/types.ts";

const base: AgendaResult = { pointer: "X", discussion: "d", decision: "Not defined", responsibility: "r" };

test("normalizeAgenda turns empty values into 'Not defined' and trims", () => {
  const r = normalizeAgenda({ ...base, discussion: "   ", decision: "  decided  to do  it " });
  assert.equal(r.discussion, NOT_DEFINED);
  assert.equal(r.decision, "decided to do it");
});

test("normalizeAgenda strips a 'Responsibility is given to:' prefix", () => {
  const r = normalizeAgenda({ ...base, responsibility: "Responsibility is given to: Dr. Arjun Ghatule" });
  assert.equal(r.responsibility, "Dr. Arjun Ghatule");
});

test("responsibilityGuard keeps a name that appears in the transcript", () => {
  const r = responsibilityGuard({ ...base, responsibility: "Dr. Arjun Ghatule" }, "the owner is arjun ghatule");
  assert.equal(r.responsibility, "Dr. Arjun Ghatule");
});

test("responsibilityGuard downgrades a name that never appears in the transcript", () => {
  const r = responsibilityGuard({ ...base, responsibility: "Jane Appleseed" }, "we discussed the process");
  assert.equal(r.responsibility, NOT_DEFINED);
});

test("postprocessMeeting normalizes every agenda item", () => {
  const out = postprocessMeeting(
    { meetingDate: "d", sourceTranscript: "t", engine: "e", agenda: [{ ...base, discussion: "  " }] },
    "some transcript text about jane appleseed",
  );
  assert.equal(out.agenda[0].discussion, NOT_DEFINED);
  assert.equal(out.agenda[0].responsibility, NOT_DEFINED);
});
