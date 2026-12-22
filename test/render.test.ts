import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMinutesDoc, formatMeetingDate } from "../src/render/minutes.ts";
import type { MeetingResult } from "../src/types.ts";

const M: MeetingResult = {
  meetingDate: "2026-01-07",
  sourceTranscript: "x.vtt",
  engine: "local",
  agenda: [
    { pointer: "Faculty Accolades", discussion: "Felicitation.", decision: "Not defined", responsibility: "Not defined" },
    { pointer: "GDPI (APG)", discussion: "Process owners.", decision: "Owners to be identified.", responsibility: "Dr. Arjun Ghatule" },
  ],
};

test("formatMeetingDate converts ISO to DD-MMM-YYYY", () => {
  assert.equal(formatMeetingDate("2026-01-07"), "07-Jan-2026");
  assert.equal(formatMeetingDate("2025-12-24"), "24-Dec-2025");
  assert.equal(formatMeetingDate("not-a-date"), "not-a-date");
});

test("renderMinutesDoc produces house-style sections with the three fields", () => {
  const doc = renderMinutesDoc(M);
  assert.match(doc, /Minutes of Faculty Meeting/);
  assert.match(doc, /Date: 07-Jan-2026/);
  assert.match(doc, /1\)\. Faculty Accolades/);
  assert.match(doc, /2\)\. GDPI \(APG\)/);
  assert.match(doc, /<strong>Decision:<\/strong> Owners to be identified\./);
  assert.match(doc, /<strong>Responsibility is given to:<\/strong> Dr\. Arjun Ghatule/);
});

test("renderMinutesDoc HTML-escapes extracted text", () => {
  const doc = renderMinutesDoc({
    ...M,
    agenda: [{ pointer: "A & B", discussion: "x < y > z", decision: "Not defined", responsibility: "Not defined" }],
  });
  assert.match(doc, /A &amp; B/);
  assert.match(doc, /x &lt; y &gt; z/);
});


test("renderMinutesDoc preserves separate discussion bullets as HTML line breaks", () => {
  const doc = renderMinutesDoc({
    ...M,
    agenda: [{
      pointer: "AI Literacy",
      discussion: "- Training for non-teaching staff.\\n- Teaching staff session on 14 December.",
      decision: "Not defined",
      responsibility: "Not defined",
    }],
  });
  assert.match(doc, /Training for non-teaching staff\.<br>- Teaching staff session on 14 December\./);
});
