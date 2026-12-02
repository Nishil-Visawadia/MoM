// Scratch tool: show where agenda keywords appear in a transcript (index, time, text).
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTranscript, formatTs } from "../src/vtt.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const meeting = process.argv[2] ?? "2026-01-07";
const kws = (process.argv[3] ?? "gdpi,apg,accolad,advisory,pgdm,rural,attendance,alumni,board")
  .split(",").map((s) => s.toLowerCase().trim());

const dir = join(root, meeting);
const vtt = readdirSync(dir).find((f) => f.endsWith(".vtt"))!;
const { cues } = parseTranscript(readFileSync(join(dir, vtt), "utf8"));
console.log(`# ${meeting} / ${vtt}  (${cues.length} cues)`);
for (const kw of kws) {
  console.log(`\n== "${kw}" ==`);
  let hits = 0;
  for (const c of cues) {
    if (c.text.toLowerCase().includes(kw)) {
      hits++;
      const t = c.text.length > 90 ? c.text.slice(0, 90) + "…" : c.text;
      console.log(`  [${c.index}] ${formatTs(c.start)}  ${t}`);
    }
  }
  if (hits === 0) console.log("  (no hits)");
}
