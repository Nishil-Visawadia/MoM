# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repository is

A **production-grade, zero-npm-dependency TypeScript server and CLI** (Node ≥23.6 native
type-stripping; no build step) for the recurring faculty meetings of a business school
(WeSchool / Welingkar, PMV school). Given a raw recording transcript (WebVTT) plus an agenda,
it fills in **Discussion / Decision / Responsibility** per agenda item and renders a polished
house-style minutes document, exposed as a JSON API (`POST /api/v1/minutes`) for the upstream
ERP. `node server.ts` serves the API, web pages, and probes; `node cli.ts` processes meeting
folders; `node --test "test/**/*.test.ts"` runs the suite.

**The meeting archive is local-only.** Each meeting still lives in a top-level `YYYY-MM-DD`
folder holding the two files described below, but those folders are **gitignored**: the commit
is the production server set (what the host PC runs), not the archive. Locally the folders feed
`cli.ts`/`eval/` and remain the reference for the house style and the evaluation gold.

## Folder and file conventions

Each meeting lives in a top-level folder named by date in `YYYY-MM-DD` form (e.g. `2025-12-24`).
Every folder contains exactly two files:

1. **Raw transcript** — a WebVTT file exported from a meeting recorder, named
   `GMT<YYYYMMDD>-<HHMMSS>_Recording.transcript.vtt`. It is plain text with numbered cues,
   `HH:MM:SS.mmm --> HH:MM:SS.mmm` timestamp lines, and one line of spoken text per cue.
   Speaker labels appear at the start of lines (e.g. `5th Flr Board Room:`, `Mohit Gandhi:`).
   Most utterances are attributed to the room/location name rather than a person, so
   attributing a specific speaker from the transcript alone is unreliable.

2. **Polished minutes** — named `Meeting_Minutes_Report <D Mon YYYY>.doc` (e.g.
   `Meeting_Minutes_Report 24 Dec 2025.doc`). **Despite the `.doc` extension, this is an HTML
   file**, not a binary Word document. Edit it as text/HTML; it opens directly in a browser.

## Gotchas when editing the minutes (`.doc`)

- **The files are HTML, not binary Word.** Treat them as text. Do not open or re-save through
  a binary `.doc` toolchain; do that and the content will be destroyed.
- **Ignore the leading boilerplate at the top of every document.** Both existing minutes begin
  with a `<link rel="SHORTCUT ICON">` line and a `<script language='JavaScript'>` block
  (`window.history.forward(1)`, `SetFocus`, `fmOnly`, "Please enter F or M only."). This is
  leftover from an ERP/web template — it is not meaningful content. Preserve it as-is when
  editing an existing document, but it is not part of the meeting content.
- **The actual minutes begin** at `<center><strong>Minutes of Faculty Meeting</strong></center>`.

## Minutes document structure and style

Follow the established structure when authoring or editing minutes:

- Centered bold title: `Minutes of Faculty Meeting`.
- Centered bold `Date: DD-MMM-YYYY` line (e.g. `Date: 24-Dec-2025`, `Date: 07-Jan-2026`).
- Intro sentence: `The Faculty meeting was held on DD-MMM-YYYY at <time> in fifth floor
  board room. Following points were discussed in the meeting.` (In existing docs the meeting
  time is often left blank.)
- Numbered sections, each a bold heading of the form `N). Section Title` (a closing paren,
  then a period, then a space — e.g. `1). Faculty Accolades`), followed by `<p>` paragraphs.
  `1). Faculty Accolades` is a standing first item in every meeting. Where an action is
  assigned, the responsible person is usually named **in the heading itself**, appended after
  the topic with `-` or in parentheses (e.g. `3). PGDM Advisory Board Meeting-Vandana Panwar`,
  `4). Rural - Academic and Advisory Board Meeting_23-12-2025 (Rachana)`); the section also
  closes with `<strong>Responsibility is given to: </strong>` followed by the name. Use
  `<ol><li>` for enumerated sub-points; a section may also contain an inline data table (e.g.
  a faculty attendance table).
- Tone is formal, passive, third-person ("The Group Director briefed…", "It was
  recommended…"). The minutes condense the full transcript into clean summaries — they do not
  reproduce the transcript verbatim.

## Date conventions (read carefully)

- **The folder is named by the meeting date** in ISO `YYYY-MM-DD`, and it should agree with
  the in-document date and the transcript filename. Examples: folder `2025-12-24` =
  `24-Dec-2025` = transcript `GMT20251224-…`; folder `2026-01-07` = `07-Jan-2026` = transcript
  `GMT20260107-…`.
- **In-document format** is `DD-MMM-YYYY` (e.g. `24-Dec-2025`, `07-Jan-2026`). The
  **transcript filename** encodes the date and recording-start time as `GMT<YYYYMMDD>-<HHMMSS>`
  (e.g. `GMT20260107-095758` = 09:57:58).
- **If a folder's date ever disagrees with the meeting date**, treat the in-document and
  transcript dates as authoritative and rename the folder to the meeting date. (One folder had
  been misfiled as `2026-01-12` for a 7 Jan 2026 meeting and was corrected to `2026-01-07`.)
