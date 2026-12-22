import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseGoldDoc, findDoc } from "../eval/gold.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("integration: parse the Jan 2026 gold minutes into 5 sections with a real owner", { skip: !existsSync(join(root, "2026-01-07")) }, () => {
  const doc = readFileSync(findDoc(join(root, "2026-01-07")), "utf8");
  const sections = parseGoldDoc(doc);
  assert.equal(sections.length, 5);
  assert.equal(sections[0].title.startsWith("Faculty Accolades"), true);
  // Section 2 (GDPI) assigns Dr. Arjun Ghatule.
  assert.equal(sections[1].responsibility, "Dr. Arjun Ghatule");
  // At least one section has explicit decision bullets.
  assert.ok(sections.some((s) => s.decisionText.length > 0), "expected some decision bullets");
  // Every section has prose.
  assert.ok(sections.every((s) => s.text.length > 0), "each section should have prose");
});

test("parseGoldDoc handles a synthetic doc", () => {
  const html =
    "<strong>1). Item One</strong><br><p>Some discussion text.</p>" +
    "<strong>Responsibility is given to: </strong><p>Ms. Jane Roe</p><br>" +
    "<strong>2). Item Two</strong><br><ol><li>Decision A</li><li>Decision B</li></ol><p>More prose.</p>";
  const sections = parseGoldDoc(html);
  assert.equal(sections.length, 2);
  assert.equal(sections[0].responsibility, "Ms. Jane Roe");
  assert.equal(sections[1].decisionText, "Decision A Decision B");
});
