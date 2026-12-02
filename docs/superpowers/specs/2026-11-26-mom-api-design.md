# MoM API — test-data (2026-11-26) design

## Intent

The three earlier meetings were train data (gold `.doc` minutes available). `2026-11-26` is the
first **test** meeting: it has only a VTT transcript and an ERP-style `meeting_agenda.csv`.
The upstream software will convert that CSV to JSON and call our project through an
industry-standard HTTP API; we respond in JSON — **the same row shape as the input CSV, with
`Discussions`, `Decision` and `Responsibility` filled in**. The existing web page must keep
working.

## Inputs

- Transcript: WebVTT text (e.g. `2026-11-26/GMT20261126-052207_Recording.transcript.vtt`).
- Agenda: the CSV's rows. Columns: `id, agenda_head, Attachment, Decision, Discussions,
  Responsibility, Continue in further meeting` — the three D/D/R columns arrive **empty**;
  `agenda_head` carries the pointer (often with a trailing `(Name)` owner).
- Data quirks found in the real file: CRLF endings, quoted fields containing commas, and
  double-encoded UTF-8 (`"â€“"` where an en-dash belongs). Needs a safe mojibake repair.

## API (versioned REST, JSON in/out, no new dependencies)

- `POST /api/v1/minutes` — the main endpoint.
  - Request body:
    ```json
    {
      "meetingDate": "2026-11-26",        // optional, echoed back
      "transcript": "<VTT text>",          // required
      "agenda": [                          // required
        { "id": 1339, "agenda_head": "...", "Attachment": "--",
          "Decision": "", "Discussions": "", "Responsibility": "",
          "Continue in further meeting": "" }
      ],
      "engine": "local",                   // optional ("local" | "extractive")
      "model": "...", "endpoint": "..."    // optional overrides
    }
    ```
    `agenda` is defensive: row objects (the CSV shape), an array of plain title strings, a
    JSON array string, one-title-per-line text, or raw CSV text all work.
  - `200` response — **same row shape as input**, three columns filled:
    ```json
    {
      "status": "ok",
      "meetingDate": "2026-11-26",
      "engine": "local",
      "agenda": [ { "id": 1339, "agenda_head": "...", "Attachment": "--",
                    "Decision": "...|Not defined",
                    "Discussions": "...|Not defined",
                    "Responsibility": "...|Not defined",
                    "Continue in further meeting": "" } ],
      "minutesDoc": "<house-style HTML minutes>"
    }
    ```
    A row that failed carries an extra `error` key.
- `GET /healthz` — `{ "status": "ok" }`.
- `POST /api/extract` — the pre-existing endpoint, kept unchanged for compatibility.
- Errors use a standard envelope with proper status codes:
  `400` `INVALID_JSON` / `413` `PAYLOAD_TOO_LARGE` / `422` `VALIDATION_FAILED` /
  `404` `NOT_FOUND` / `405` `METHOD_NOT_ALLOWED` / `500` `INTERNAL` →
  `{ "error": { "code": "...", "message": "..." } }`.
- CORS: `Access-Control-Allow-Origin: *` + `OPTIONS` preflight (the ERP frontend may be
  cross-origin). Body size cap 50 MB.

Approaches considered: (a) extend the existing flat `/api/extract` — rejected, it is
unversioned and the request/response shape is not what the ERP expects; (b) this: one
versioned endpoint that echoes the ERP's own row shape; (c) per-item endpoints — rejected,
the engine does one LLM call per meeting, so per-item endpoints would be a false model.
The user picked (b) and specified the row-echo response.

## Parts

- **`src/csv.ts`** (new) — RFC-4180 CSV parser (quotes, embedded commas/newlines, CRLF,
  BOM), `csvToObjects()` (header→row objects), and `repairMojibake()` (cp1252→UTF-8
  double-encoding fix, applied only when the text shows the characteristic `â€`/`Ã` marker
  sequences and the repair round-trips cleanly — never touches legitimate accented text).
- **`src/agenda.ts`** — `loadAgenda` gains a third fallback: any `*.csv` in the meeting
  folder (pointer = `agenda_head` column, mojibake-repaired). Order stays: `agenda.json` →
  `Agenda….doc` → CSV.
- **`server.ts`** — new router: v1 endpoint (validate → normalize rows → run the same
  `extractMeeting` path as the CLI → merge results back into the original row objects),
  health, legacy endpoint, CORS, size cap, error envelope.
- **`web/index.html`** — accepts `.csv` in the agenda picker (client-side parse to rows,
  preview of the `agenda_head` column in the textarea), posts to `/api/v1/minutes`, keeps
  the per-item cards and the `.doc` download, and adds a copyable raw-JSON-response box
  (the exact payload the ERP would receive).
- **CLI** — unchanged; `node cli.ts --meeting 2026-11-26` now works through the CSV
  fallback and writes `out/2026-11-26.json` + `out/2026-11-26_minutes.doc`.
- **Tests** — `test/csv.test.ts` (parser + mojibake, incl. a non-regression case for
  legitimate accents); server tests for the v1 contract (row echo, fill-in, validation,
  legacy parity); agenda CSV-fallback test. Full suite must stay green.
- **Run & verify** — `node cli.ts --meeting 2026-11-26` (local LLM engine), then a live
  end-to-end API call (VTT + CSV-derived JSON) with the response saved to
  `out/2026-11-26_api_response.json`.

## Non-goals

- No auth, no DB, no async job queue — extraction is one synchronous LLM call; the ERP
  tolerates the wait. (Deployment notes in the README cover the no-auth LAN reality.)
- No changes to the extractive/local engines, post-processing, or minutes house style.
- No binary-doc or new npm dependencies.
