// Render a MeetingResult as a polished minutes document in the repo's house style:
// centered title + date + intro sentence, then numbered bold sections. Each section carries
// the three extracted fields — Discussion, Decision, Responsibility — as labeled lines.
// The output is HTML (the ".doc" files in this repo are HTML, not binary Word).
import type { AgendaResult, MeetingResult } from "../types.ts";
import { NOT_DEFINED } from "../postprocess.ts";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-01-07" -> "07-Jan-2026" (the in-document date format). Pass-through if not ISO. */
export function formatMeetingDate(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  const [, y, mo, d] = m;
  return `${d}-${MONTHS[parseInt(mo, 10) - 1]}-${y}`;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fieldLine(label: string, value: string): string {
  const shown = escapeHtml(value && value.trim() ? value : NOT_DEFINED).replace(/\\r?\\n/g, "<br>");
  return `<p><strong>${label}</strong> ${shown}</p>`;
}

function section(i: number, a: AgendaResult): string {
  return [
    `<p><strong>${i + 1}). ${escapeHtml(a.pointer)}</strong></p>`,
    fieldLine("Discussion:", a.discussion),
    fieldLine("Decision:", a.decision),
    fieldLine("Responsibility is given to:", a.responsibility),
    "",
  ].join("\n");
}

export function renderMinutesDoc(meeting: MeetingResult): string {
  const date = formatMeetingDate(meeting.meetingDate);
  const body = meeting.agenda.map((a, i) => section(i, a)).join("\n");
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Minutes of Faculty Meeting - ${date}</title>
</head>
<body>
<center><strong>Minutes of Faculty Meeting</strong></center>
<center><strong>Date: ${date}</strong></center>
<p>The Faculty meeting was held on ${date} at &nbsp; in fifth floor board room. Following points
were discussed in the meeting.</p>
${body}</body>
</html>
`;
}
