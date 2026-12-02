// Structured JSON output.
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { MeetingResult } from "../types.ts";

export function writeJson(outPath: string, meeting: MeetingResult): void {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(meeting, null, 2) + "\n", "utf8");
}
