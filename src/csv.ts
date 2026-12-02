// CSV handling for the ERP agenda export (meeting_agenda.csv).
// The ERP column layout is:
//   id, agenda_head, Attachment, Decision, Discussions, Responsibility, Continue in further meeting
// Parsed as an RFC-4180-ish subset: quoted fields, embedded commas/newlines, CRLF endings, BOM.
// Also fixes the double-encoded UTF-8 ("mojibake") the ERP export occasionally carries.

/** Parse CSV text into a grid of fields. Rows that are entirely blank are dropped. */
export function parseCsv(text: string): string[][] {
  const s = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"' && field.trim() === "") {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += c;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((v) => v.trim() !== ""));
}

/** Parse a headerless CSV text into row objects keyed by the first (header) row. */
export function csvToObjects(text: string): Record<string, string>[] {
  const rows = parseCsv(text);
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => {
    const obj: Record<string, string> = {};
    header.forEach((h, i) => {
      if (h) obj[h] = (r[i] ?? "").trim();
    });
    return obj;
  });
}

/** True when the first CSV row looks like the ERP header (carries an agenda-head column). */
export function isAgendaCsv(text: string): boolean {
  const firstLine = text.replace(/^﻿/, "").split(/\r?\n/, 1)[0] ?? "";
  return /agenda[_\s-]*head/i.test(firstLine);
}

/**
 * Repair UTF-8 text that was decoded as Windows-1252 and re-encoded as UTF-8
 * (e.g. an en-dash arriving as "â€“"). Conservative: only touches a string when it
 * shows the characteristic double-encoding marker sequences AND the full repair
 * round-trips — legitimate accented text ("château") and non-cp1252 text are
 * never modified.
 */
const MOJIBAKE_MARKER =
  /Â[\u0080-¿]|Ã[\u0080-¿]|â[€"“”„‟†‡…‰‹›™ŠšŒœŽŸ°±µ¶·˜˙]/;

/** The 22 characters Windows-1252 maps into the 0x80–0x9F range (Latin-1 covers the rest). */
const CP1252_SPECIAL: Record<string, number> = {
  "€": 0x80, "‚": 0x82, "ƒ": 0x83, "„": 0x84, "…": 0x85,
  "†": 0x86, "‡": 0x87, "ˆ": 0x88, "‰": 0x89, "Š": 0x8a,
  "‹": 0x8b, "Œ": 0x8c, "Ž": 0x8e, "‘": 0x91, "’": 0x92,
  "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97,
  "˜": 0x98, "™": 0x99, "š": 0x9a, "›": 0x9b, "œ": 0x9c,
  "ž": 0x9e, "Ÿ": 0x9f,
};

/** Encode a string as Windows-1252 bytes, or null if any character cannot be encoded. */
function cp1252Encode(s: string): Uint8Array | null {
  const out: number[] = [];
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    let byte: number;
    if (code < 0x80) byte = code;
    else if (code >= 0xa0 && code <= 0xff) byte = code;
    else {
      const mapped = CP1252_SPECIAL[ch];
      if (mapped === undefined) return null;
      byte = mapped;
    }
    out.push(byte);
  }
  return new Uint8Array(out);
}

export function repairMojibake(s: string): string {
  if (!s || !MOJIBAKE_MARKER.test(s)) return s;
  const bytes = cp1252Encode(s);
  if (!bytes) return s; // contains characters outside cp1252 — leave alone
  try {
    const fixed = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return fixed !== s && !fixed.includes("�") ? fixed : s;
  } catch {
    return s; // the bytes are not valid UTF-8 — leave alone
  }
}
