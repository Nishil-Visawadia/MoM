// Shared domain types for the MoM extractor.

/** One WebVTT cue: a short span of spoken text with timing and (usually) a speaker label. */
export interface Cue {
  index: number;
  /** start time in seconds */
  start: number;
  /** end time in seconds */
  end: number;
  /** speaker label if the transcript provides one (often a room name). */
  speaker?: string;
  /** the spoken text for this cue. */
  text: string;
}

export interface Transcript {
  cues: Cue[];
  /** total duration in seconds. */
  durationSec: number;
}

/** Extracted Discussion / Decision / Responsibility for a single agenda item. */
export interface AgendaResult {
  pointer: string;
  discussion: string;
  decision: string;
  responsibility: string;
  /** whether the engine processed this item (= span found for extractive; true for local). */
  located?: boolean;
  /** set when the engine could not produce a result (e.g. LLM request failed). */
  error?: string;
  /** diagnostic: transcript seconds where this item's span starts (undefined if not found). */
  spanStartSec?: number;
  /** diagnostic: transcript seconds where this item's span ends. */
  spanEndSec?: number;
}

export interface MeetingResult {
  meetingDate: string;
  sourceTranscript: string;
  engine: string;
  agenda: AgendaResult[];
}

/** Pluggable extraction strategy (extractive = no model; local = local LLM in Phase 2). */
export interface ExtractionEngine {
  name: string;
  /** Optional signal: aborting it must cancel an in-flight extraction (e.g. the HTTP client went away). */
  extract(transcript: Transcript, agenda: string[], signal?: AbortSignal): AgendaResult[] | Promise<AgendaResult[]>;
}
