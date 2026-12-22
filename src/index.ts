// Orchestration: read a meeting folder (transcript + agenda), run the configured engine,
// post-process, and return a MeetingResult.
import { readFileSync, readdirSync } from "node:fs";
import { join, basename } from "node:path";
import { parseTranscript, toTranscriptText } from "./vtt.ts";
import { ExtractiveEngine } from "./engines/extractive.ts";
import { LocalEngine } from "./engines/local.ts";
import { postprocessMeeting } from "./postprocess.ts";
import { loadAgenda } from "./agenda.ts";
import type { ExtractionEngine, MeetingResult, Transcript } from "./types.ts";

export interface Config {
  engine?: string;
  inputDir?: string;
  outputDir?: string;
  slice?: { threshold?: number; minFound?: number; window?: number };
  extractive?: { discussionMaxCues?: number; minFound?: number; window?: number };
  local?: {
    endpoint?: string;
    model?: string;
    temperature?: number;
    maxTokens?: number; // whole-meeting mode
    maxTokensItem?: number; // per-item mode
    maxPassageChars?: number; // maximum transcript chars sent for one agenda item
    timeoutMs?: number; // per-request (per-call in per-item mode)
    perItem?: boolean; // one LLM call per agenda item over its transcript span
    apiKey?: string;
  };
  server?: {
    apiKeys?: string[]; // accepted X-API-Key values (multiple = zero-downtime rotation)
    requireApiKey?: boolean; // true: /api/* 401s without a key (tunnel exposure); false: key optional (LAN)
    logDir?: string; // where server.jsonl goes (default "logs")
  };
}

export function makeEngine(config: Config): ExtractionEngine {
  const name = config.engine ?? "extractive";
  if (name === "extractive") {
    return new ExtractiveEngine({
      minFound: config.extractive?.minFound ?? config.slice?.threshold,
      window: config.extractive?.window ?? config.slice?.window,
      discussionMaxCues: config.extractive?.discussionMaxCues,
    });
  }
  if (name === "local") {
    if (!config.local?.endpoint || !config.local?.model)
      throw new Error('Engine "local" requires config.local.endpoint and config.local.model (see config.json).');
    return new LocalEngine({
      endpoint: config.local.endpoint,
      model: config.local.model,
      apiKey: config.local.apiKey,
      temperature: config.local.temperature,
      maxTokens: config.local.maxTokens,
      maxTokensItem: config.local.maxTokensItem,
      maxPassageChars: config.local.maxPassageChars,
      timeoutMs: config.local.timeoutMs,
      perItem: config.local.perItem,
      // per-item span locating reuses the extractive slicer and its config knobs
      slice: { minFound: config.slice?.threshold, window: config.slice?.window },
    });
  }
  throw new Error(`Unknown engine "${name}". Supported: "extractive", "local".`);
}

export function findVtt(meetingDir: string): string {
  const f = readdirSync(meetingDir).find((x) => x.toLowerCase().endsWith(".vtt"));
  if (!f) throw new Error(`No .vtt transcript found in ${meetingDir}`);
  return join(meetingDir, f);
}

export function listMeetings(inputDir: string): string[] {
  return readdirSync(inputDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
    .map((d) => d.name)
    .sort();
}

/**
 * Run the configured engine over an in-memory transcript + agenda and return the post-processed
 * MeetingResult. Used by the CLI (after reading a meeting folder) and by the web server (after
 * an upload), so both share the exact same extraction path.
 */
export async function extractMeeting(
  meetingDate: string,
  sourceTranscript: string,
  transcript: Transcript,
  agenda: string[],
  config: Config,
  signal?: AbortSignal,
): Promise<MeetingResult> {
  const engine = makeEngine(config);
  const raw = await engine.extract(transcript, agenda, signal);
  const meeting: MeetingResult = { meetingDate, sourceTranscript, engine: engine.name, agenda: raw };
  return postprocessMeeting(meeting, toTranscriptText(transcript.cues));
}

export async function runMeeting(inputDir: string, date: string, config: Config): Promise<MeetingResult> {
  const meetingDir = join(inputDir, date);
  const vttPath = findVtt(meetingDir);
  const agenda = loadAgenda(meetingDir);
  const transcript = parseTranscript(readFileSync(vttPath, "utf8"));
  return extractMeeting(date, basename(vttPath), transcript, agenda, config);
}
