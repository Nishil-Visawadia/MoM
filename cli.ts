// Command line entry point.
//   node cli.ts --meeting <YYYY-MM-DD|all> [--engine extractive|local] [--model m] [--endpoint url] [--input-dir .] [--output-dir out] [--verbose]
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runMeeting, listMeetings, type Config } from "./src/index.ts";
import { writeJson } from "./src/render/json.ts";
import { renderMinutesDoc } from "./src/render/minutes.ts";
import { NOT_DEFINED } from "./src/postprocess.ts";
import { formatTs } from "./src/vtt.ts";

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      out[key] = next === undefined || next.startsWith("--") ? "true" : next;
    }
  }
  return out;
}

function loadConfig(path: string): Config {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

const args = parseArgs(process.argv.slice(2));
const config: Config = loadConfig(args["config"] ?? "config.json");
const inputDir = args["input-dir"] ?? config.inputDir ?? ".";
const outputDir = args["output-dir"] ?? config.outputDir ?? "out";
if (args["engine"]) config.engine = args["engine"];
if (args["model"]) (config.local ??= {}).model = args["model"];
if (args["endpoint"]) (config.local ??= {}).endpoint = args["endpoint"];
const verbose = args["verbose"] === "true";

const locatedCount = (agenda: { located?: boolean; spanStartSec?: number }[]) =>
  agenda.filter((a) => a.located ?? a.spanStartSec !== undefined).length;

const meeting = args["meeting"] ?? "all";
const dates = meeting === "all" ? listMeetings(inputDir) : [meeting];
if (dates.length === 0) {
  console.error(`No meetings found in ${inputDir}.`);
  process.exit(1);
}

let exitCode = 0;
for (const date of dates) {
  try {
    const result = await runMeeting(inputDir, date, config);
    const outPath = join(outputDir, `${date}.json`);
    writeJson(outPath, result);
    const docPath = join(outputDir, `${date}_minutes.doc`);
    writeFileSync(docPath, renderMinutesDoc(result), "utf8");
    const located = locatedCount(result.agenda);
    const withResp = result.agenda.filter((a) => a.responsibility !== NOT_DEFINED).length;
    console.log(
      `${date}: ${result.agenda.length} agenda items [${result.engine}] (${located} located, ${withResp} with responsibility) -> ${outPath}`,
    );
    if (verbose) {
      for (const a of result.agenda) {
        const where = a.spanStartSec !== undefined ? ` [${formatTs(a.spanStartSec!)}–${formatTs(a.spanEndSec!)}]` : "";
        console.log(`  - ${a.pointer}${where}`);
        console.log(`      discussion: ${a.discussion.slice(0, 110)}`);
        console.log(`      decision: ${a.decision.slice(0, 110)}`);
        console.log(`      responsibility: ${a.responsibility}`);
        if (a.error) console.log(`      error: ${a.error}`);
      }
    }
  } catch (err) {
    console.error(`${date}: ERROR ${(err as Error).message}`);
    exitCode = 1;
  }
}
process.exit(exitCode);
