import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCsv, csvToObjects, isAgendaCsv, repairMojibake } from "../src/csv.ts";

// Non-ASCII characters are written as \u escapes: the actual meeting data carries
// Windows-1252 mojibake, and these exact code points are what is under test.
//   U+00E2 = â   U+20AC = €   U+201C = "   U+201D = "   U+2013 = –   U+2014 = —
//   U+0153 = œ   U+0178 = Ÿ   U+00C3 = Ã   U+00A9 = ©   U+00E9 = é

test("parseCsv handles the ERP header + quoted fields with commas, CRLF, and blank lines", () => {
  const text =
    "id,agenda_head,Attachment,Decision\r\n" +
    '1339,Certificate Distribution Ceremony at Shirdi- (PGPTM)- Batch II (24/11/2026) RA,--,,\r\n' +
    '\r\n' +
    '1343,"Alumni Insights- PGPM Ebiz  (Dr. Meenakshi Kumar, Bijith)",--,,\r\n' +
    "1344,WeBiz Fest-(Dr. Mahima Mathur)- ,--,,\r\n";
  const grid = parseCsv(text);
  assert.equal(grid.length, 4); // header + 3 data rows, blank line dropped
  assert.deepEqual(grid[0], ["id", "agenda_head", "Attachment", "Decision"]);
  assert.equal(grid[2][1], "Alumni Insights- PGPM Ebiz  (Dr. Meenakshi Kumar, Bijith)");
  assert.equal(grid[3][1].trim(), "WeBiz Fest-(Dr. Mahima Mathur)-");
});

test("parseCsv handles embedded newlines in quoted fields and a BOM", () => {
  const text = "﻿a,b\n\"line one\nline two\",x\n";
  assert.deepEqual(parseCsv(text), [["a", "b"], ["line one\nline two", "x"]]);
});

test("parseCsv handles escaped quotes", () => {
  assert.deepEqual(parseCsv('a\n"he said ""hi""",x\n'), [["a"], ["he said \"hi\"", "x"]]);
});

test("csvToObjects maps the header row to keys and trims values", () => {
  const rows = csvToObjects("id,agenda_head,Decision\n1339,  Faculty Accolades  ,\n");
  assert.deepEqual(rows, [{ id: "1339", agenda_head: "Faculty Accolades", Decision: "" }]);
});

test("csvToObjects returns [] for header-only or empty input", () => {
  assert.deepEqual(csvToObjects("id,agenda_head"), []);
  assert.deepEqual(csvToObjects(""), []);
});

test("isAgendaCsv detects the ERP header line", () => {
  assert.ok(isAgendaCsv("id,agenda_head,Attachment\r\n1339,X\r\n"));
  assert.ok(!isAgendaCsv("Faculty Accolades\nGDPI (APG)"));
  assert.ok(!isAgendaCsv("[]"));
});

test("repairMojibake fixes the double-encoded en dash from the real 2026-11-26 export", () => {
  // "–" (U+2013) arrives as â + € + " after UTF-8 -> cp1252 -> UTF-8 double encoding.
  const mojibake = "Upcoming- Industry Round Table Conference 2026 â€“(CG)";
  assert.equal(repairMojibake(mojibake), "Upcoming- Industry Round Table Conference 2026 –(CG)");
});

test("repairMojibake fixes quotes, em dash, and é in one string", () => {
  // the double encoding of: said “hello” — café
  const mojibake = "â€œhello â€” cafÃ©";  // “, —, é all double-encoded (" would be a cp1252 hole)
  assert.equal(repairMojibake(mojibake), "“hello — café");
});

test("repairMojibake leaves legitimate accented text alone", () => {
  assert.equal(repairMojibake("château"), "château");
  assert.equal(repairMojibake("naïve résumé"), "naïve résumé");
  assert.equal(repairMojibake("faculty accolades 2026"), "faculty accolades 2026");
});

test("repairMojibake leaves non-cp1252 text alone (guard, not corruption)", () => {
  const s = "mixed 中文 and â€“ dash"; // CJK cannot be cp1252-encoded -> untouched
  assert.equal(repairMojibake(s), s);
});
