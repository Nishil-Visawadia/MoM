// Parse a polished minutes ".doc" (which is actually HTML) into per-section gold:
// title, prose text, explicit decision bullets, and the responsibility name.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface GoldSection {
  number: number;
  title: string;
  text: string;
  decisionText: string;
  responsibility: string; // "" when the doc assigns none
}

export function findDoc(meetingDir: string): string {
  // A meeting folder can hold more than one ".doc" (an "Agenda … .doc" alongside the polished
  // "Meeting_Minutes_Report … .doc"). The gold is always the minutes report, so prefer that.
  const docs = readdirSync(meetingDir).filter((x) => x.toLowerCase().endsWith(".doc"));
  const minutes = docs.find((x) => /meeting[\s_-]*minutes/i.test(x));
  const f = minutes ?? docs[0];
  if (!f) throw new Error(`No .doc minutes found in ${meetingDir}`);
  return join(meetingDir, f);
}

export function stripTags(s: string): string {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const SECTION = /<strong>\s*(\d+)\)\s*\.?\s*([^<]+?)\s*<\/strong>/g;

export function parseGoldDoc(html: string): GoldSection[] {
  const marks: { number: number; title: string; start: number; end: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = SECTION.exec(html)) !== null) {
    marks.push({ number: Number(m[1]), title: m[2].trim(), start: m.index, end: SECTION.lastIndex });
  }
  return marks.map((mk, i) => {
    const bodyEnd = i + 1 < marks.length ? marks[i + 1].start : html.length;
    const body = html.slice(mk.end, bodyEnd);
    const paras = [...body.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((x) => stripTags(x[1])).filter(Boolean);
    const items = [...body.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((x) => stripTags(x[1])).filter(Boolean);
    const respM = body.match(/Responsibility is given to[\s\S]{0,40}?<p>([\s\S]*?)<\/p>/);
    return {
      number: mk.number,
      title: mk.title,
      text: paras.join(" "),
      decisionText: items.join(" "),
      responsibility: respM ? stripTags(respM[1]).trim() : "",
    };
  });
}
