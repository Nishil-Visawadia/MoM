// Run the configured engine over all meetings, score against the gold minutes, and report.
//   node eval/run.ts [--engine extractive|local] [--model m] [--endpoint url]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runMeeting, listMeetings, type Config } from "../src/index.ts";
import { findDoc, parseGoldDoc } from "./gold.ts";
import { scoreMeeting } from "./metrics.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const inputDir = ".";
const outputDir = "out";
const config: Config = JSON.parse(readFileSync("config.json", "utf8"));
if (arg("engine")) config.engine = arg("engine");
if (arg("model")) (config.local ??= {}).model = arg("model");
if (arg("endpoint")) (config.local ??= {}).endpoint = arg("endpoint");

const dates = listMeetings(inputDir);
if (dates.length === 0) {
  console.error(`No meetings found in ${inputDir}.`);
  process.exit(1);
}
mkdirSync(outputDir, { recursive: true });

const pct = (x: number | null) => (x === null ? "  n/a " : `${(x * 100).toFixed(0).padStart(3)}%`);

for (const date of dates) {
  const results = await runMeeting(inputDir, date, config);
  const gold = parseGoldDoc(readFileSync(findDoc(join(inputDir, date)), "utf8"));
  const score = scoreMeeting(date, results.engine, results.agenda, gold);
  const tag = config.engine && config.engine !== "extractive" ? `_${config.engine}` : "";
  writeFileSync(join(outputDir, `${date}${tag}_eval.json`), JSON.stringify(score, null, 2) + "\n");

  const model = config.local?.model ? `, model: ${config.local.model}` : "";
  console.log(`\n=== ${date}  (engine: ${score.engine}${model}) ===`);
  const respRecall =
    score.responsibilityAssignedCount > 0
      ? `${(score.responsibilityAssignedMatch / score.responsibilityAssignedCount) * 100 | 0}%`
      : "n/a";
  console.log(
    `located ${pct(score.locatedRate)}   resp match ${pct(score.responsibilityMatchRate)}   resp recall(assigned ${score.responsibilityAssignedMatch}/${score.responsibilityAssignedCount}) ${respRecall}   decision J ${pct(
      score.avgDecisionJaccard,
    )}   discussion J ${pct(score.avgDiscussionJaccard)}`,
  );
  for (const it of score.items) {
    const loc = it.located ? "" : "  (not located)";
    const resp = it.goldResponsibility || "-";
    const mark = it.responsibilityMatch ? "OK " : "XX ";
    console.log(`  [${mark}] ${it.pointer}${loc}`);
    console.log(`        gold resp: ${resp}   | extracted: ${it.extractedResponsibility}`);
  }
}
