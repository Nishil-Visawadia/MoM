// Parse the agenda (list of pointer titles) for a meeting.
// Primary source: agenda.json (a JSON array of titles). Fallback: the numbered section titles
// in an "Agenda ….doc" (HTML, same <strong>N). Title</strong> style as the polished minutes).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { csvToObjects, repairMojibake } from "./csv.ts";

function strip(s: string): string {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const HEADER = /<strong>\s*(\d+)\)\s*\.?\s*([\s\S]*?)\s*<\/strong>/g;

/** Return the numbered section titles of an agenda ".doc", in document order. */
export function parseAgendaDoc(html: string): string[] {
  const out: { n: number; title: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = HEADER.exec(html)) !== null) out.push({ n: Number(m[1]), title: strip(m[2]) });
  out.sort((a, b) => a.n - b.n);
  return out.map((x) => x.title).filter(Boolean);
}

const AGENDA_HEAD_KEYS = ["agenda_head", "agenda head", "agendah", "agenda", "pointer", "title"];

/** The ERP CSV's agenda pointer column, matched case-insensitively (first hit wins). */
function agendaHeadKey(rows: Record<string, string>[]): string | undefined {
  if (!rows.length) return undefined;
  const keys = Object.keys(rows[0]).map((k) => k.toLowerCase());
  for (const want of AGENDA_HEAD_KEYS) {
    const hit = keys.find((k) => k === want);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Pointers from the ERP agenda CSV (`agenda_head` column), mojibake-repaired. */
function agendaFromCsv(csvText: string): string[] {
  const rows = csvToObjects(csvText);
  const key = agendaHeadKey(rows);
  if (!key) return [];
  return rows
    .map((r) => repairMojibake(r[key] ?? ""))
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Load the agenda for a meeting folder: agenda.json if present, else the "Agenda ….doc",
 * else any agenda CSV (the ERP export, e.g. meeting_agenda.csv).
 */
export function loadAgenda(meetingDir: string): string[] {
  const jsonPath = join(meetingDir, "agenda.json");
  if (existsSync(jsonPath)) {
    try {
      const data: unknown = JSON.parse(readFileSync(jsonPath, "utf8"));
      if (Array.isArray(data) && data.length) return data.map(String);
    } catch {
      /* malformed agenda.json — fall through to the .doc */
    }
  }
  const agendaDoc = readdirSync(meetingDir).find((x) => /agenda/i.test(x) && x.toLowerCase().endsWith(".doc"));
  if (agendaDoc) {
    const titles = parseAgendaDoc(readFileSync(join(meetingDir, agendaDoc), "utf8"));
    if (titles.length) return titles;
  }
  const csv = readdirSync(meetingDir).find((x) => /agenda/i.test(x) && x.toLowerCase().endsWith(".csv"));
  if (csv) {
    const titles = agendaFromCsv(readFileSync(join(meetingDir, csv), "utf8"));
    if (titles.length) return titles;
  }
  throw new Error(`No agenda.json, "Agenda ….doc", or agenda CSV in ${meetingDir}.`);
}
