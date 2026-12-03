// Simulates the upstream ERP software hitting our API for the 2026-11-26 test meeting:
// reads the VTT transcript and meeting_agenda.csv, converts the CSV to JSON rows
// (id, agenda_head, Attachment, Decision, Discussions, Responsibility, Continue in further meeting),
// POSTs to /api/v1/minutes, and saves the response to out/2026-11-26_api_response.json.
//
// Uses node:http (not fetch/undici) so there is no 5-minute headers timeout: an LLM
// generation can take many minutes before the response is written, and real ERP clients
// (and browsers) simply wait.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "node:http";
import { csvToObjects, repairMojibake } from "../src/csv.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const vtt = readFileSync(join(ROOT, "2026-11-26", "GMT20261126-052207_Recording.transcript.vtt"), "utf8");
const csv = readFileSync(join(ROOT, "2026-11-26", "meeting_agenda.csv"), "utf8");

// The ERP's CSV -> JSON conversion: row objects with the same column names.
const agenda = csvToObjects(csv).map((r) =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, repairMojibake(v)])),
);

const port = process.env.PORT ?? "8901";
// Production contract: meetingId + meetingDate are required; the ERP does not
// ask for the minutes doc (includeMinutesDoc stays off — web page only).
const payload = JSON.stringify({
  meetingId: "MTG-2026-11-26",
  meetingDate: "2026-11-26",
  transcript: vtt,
  agenda,
  engine: process.env.ENGINE ?? "local",
});

const started = Date.now();
const res = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
  const r = request(
    {
      host: "localhost",
      port,
      path: "/api/v1/minutes",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        "X-Request-Id": "E2E-2026-11-26-27B",
      },
    },
    resolve,
  );
  r.on("error", reject);
  r.end(payload);
});

const text = await new Promise<string>((resolve, reject) => {
  let data = "";
  res.setEncoding("utf8");
  res.on("data", (c) => (data += c));
  res.on("end", () => resolve(data));
  res.on("error", reject);
});
const secs = ((Date.now() - started) / 1000).toFixed(1);
console.log(`HTTP ${res.statusCode} in ${secs}s`);
if (res.statusCode !== 200) {
  console.error(text.slice(0, 500));
  process.exit(1);
}
const out = JSON.parse(text);
mkdirSync(join(ROOT, "out"), { recursive: true });
const outPath = join(ROOT, "out", "2026-11-26_api_response.json");
writeFileSync(outPath, JSON.stringify(out, null, 2), "utf8");
console.log(`status: ${out.status} | requestId: ${out.requestId} | meetingId: ${out.meetingId}`);
console.log(`engine: ${out.engine} | model: ${out.model} | summary: ${JSON.stringify(out.summary)}`);
console.log(`minutesDoc present (must be false): ${("minutesDoc" in out)}`);
const filled = out.agenda.filter((r: Record<string, unknown>) => String(r.Discussions) !== "Not defined").length;
const withResp = out.agenda.filter((r: Record<string, unknown>) => String(r.Responsibility) !== "Not defined").length;
const withDec = out.agenda.filter((r: Record<string, unknown>) => String(r.Decision) !== "Not defined").length;
const errs = out.agenda.filter((r: Record<string, unknown>) => r.error).length;
console.log(`discussions: ${filled}/${out.agenda.length} | decisions: ${withDec} | responsibilities: ${withResp} | errors: ${errs}`);
console.log(`saved: ${outPath}`);
