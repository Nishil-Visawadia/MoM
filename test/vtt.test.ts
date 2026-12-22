import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseVtt, parseTranscript, parseTimestamp, formatTs } from "../src/vtt.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("parseTimestamp handles H:M:S and M:S", () => {
  assert.equal(parseTimestamp("00:00:10.120"), 10.12);
  assert.equal(parseTimestamp("01:00:00.000"), 3600);
  assert.equal(parseTimestamp("05:03.500"), 303.5);
});

test("formatTs renders minutes:seconds and hours", () => {
  assert.equal(formatTs(65), "01:05");
  assert.equal(formatTs(3600 + 30), "1:00:30");
});

const FIXTURE = [
  "WEBVTT",
  "",
  "1",
  "00:00:10.120 --> 00:00:11.630",
  "5th Flr Board Room: Hey, good afternoon.",
  "",
  "2",
  "00:00:12.000 --> 00:00:20.000",
  "Mohit Gandhi: The GDPI process will be discussed.",
  "We must finalize the panelists.",
  "",
  "3",
  "00:00:21.000 --> 00:00:25.000",
  "No speaker line here just plain text",
].join("\n");

test("parseVtt extracts timing, speaker, and multi-line text", () => {
  const cues = parseVtt(FIXTURE);
  assert.equal(cues.length, 3);

  assert.equal(cues[0].start, 10.12);
  assert.equal(cues[0].end, 11.63);
  assert.equal(cues[0].speaker, "5th Flr Board Room");
  assert.equal(cues[0].text, "Hey, good afternoon.");

  assert.equal(cues[1].speaker, "Mohit Gandhi");
  assert.equal(
    cues[1].text,
    "The GDPI process will be discussed. We must finalize the panelists.",
  );

  assert.equal(cues[2].speaker, undefined);
  assert.equal(cues[2].text, "No speaker line here just plain text");
});

test("parseVtt tolerates missing cue numbers", () => {
  const cues = parseVtt("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nBob: hi there\n\n");
  assert.equal(cues.length, 1);
  assert.equal(cues[0].speaker, "Bob");
  assert.equal(cues[0].text, "hi there");
});

test("integration: real Jan 2026 transcript parses to a long, well-shaped transcript", { skip: !existsSync(join(root, "2026-01-07", "GMT20260107-095758_Recording.transcript.vtt")) }, () => {
  const file = join(
    root,
    "2026-01-07",
    "GMT20260107-095758_Recording.transcript.vtt",
  );
  const { cues, durationSec } = parseTranscript(readFileSync(file, "utf8"));
  assert.ok(cues.length > 300, `expected >300 cues, got ${cues.length}`);
  // Meeting ran ~1h09m; allow a wide band.
  assert.ok(durationSec > 3000 && durationSec < 5000, `duration ${durationSec}s out of band`);
  // Most cues carry the board-room speaker label.
  const withSpeaker = cues.filter((c) => c.speaker).length;
  assert.ok(withSpeaker > cues.length * 0.5, "expected most cues to have a speaker");
});
