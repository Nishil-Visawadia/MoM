import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAgendaDoc, loadAgenda } from "../src/agenda.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("parseAgendaDoc handles multi-line titles and nested spans", () => {
  const html =
    "<strong>1). Faculty Accolades</strong>" +
    "<strong>2). Special Session on &quot;Global events&quot; to\nstudents</strong>" +
    "<strong>3). <span class=SpellE>LfB</span> Workshop</strong>";
  assert.deepEqual(parseAgendaDoc(html), [
    "Faculty Accolades",
    'Special Session on "Global events" to students',
    "LfB Workshop",
  ]);
});

test("loadAgenda prefers agenda.json when present (2026-01-07)", { skip: !existsSync(join(root, "2026-01-07")) }, () => {
  assert.ok(loadAgenda(join(root, "2026-01-07")).includes("GDPI (APG)"));
});

test("loadAgenda falls back to the ERP CSV when no agenda.json/.doc (2026-11-26)", { skip: !existsSync(join(root, "2026-11-26")) }, () => {
  const agenda = loadAgenda(join(root, "2026-11-26"));
  assert.equal(agenda.length, 22);
  assert.ok(agenda.includes("Faculty Accolades"));
  // quoted field with an embedded comma survives
  assert.ok(agenda.some((t) => t.includes("Dr. Meenakshi Kumar, Bijith")));
  // the double-encoded en dash is repaired
  assert.ok(agenda.some((t) => t === "Upcoming- Industry Round Table Conference 2026 – (CG)"));
});


test("loadAgenda falls back to the Agenda .doc when no agenda.json (2026-03-10)", { skip: !existsSync(join(root, "2026-03-10")) }, () => {
  const agenda = loadAgenda(join(root, "2026-03-10"));
  assert.ok(agenda.length >= 7, `expected >=7 agenda points, got ${agenda.length}`);
  assert.ok(agenda.includes("Faculty Accolades"));
  assert.ok(agenda.some((t) => t.includes("Kolkata GDPI")));
});
