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

test("normalizeAgenda maps model junk placeholders to 'Not defined' (all three fields)", () => {
  for (const junk of ["undefined", "null", "None", "N/A", "n.a.", "TBD", "unknown", "No decision", "Not stated"]) {
    const r = normalizeAgenda({ ...base, discussion: junk, decision: junk, responsibility: junk });
    assert.equal(r.discussion, NOT_DEFINED, `discussion "${junk}"`);
    assert.equal(r.decision, NOT_DEFINED, `decision "${junk}"`);
    assert.equal(r.responsibility, NOT_DEFINED, `responsibility "${junk}"`);
  }
});

test("normalizeAgenda keeps real values that merely contain placeholder words", () => {
  const r = normalizeAgenda({ ...base, decision: "None of the above was adopted", responsibility: "Arjun Ghatule" });
  assert.equal(r.decision, "None of the above was adopted");
  assert.equal(r.responsibility, "Arjun Ghatule");
});

test("postprocessMeeting normalizes every agenda item", () => {
  const out = postprocessMeeting(
    { meetingDate: "d", sourceTranscript: "t", engine: "e", agenda: [{ ...base, discussion: "  " }] },
    "some transcript text about jane appleseed",
  );
  assert.equal(out.agenda[0].discussion, NOT_DEFINED);
  assert.equal(out.agenda[0].responsibility, NOT_DEFINED);
});
