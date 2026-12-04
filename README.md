# MoM Extractor

Extracts **Discussion / Decision / Responsibility** for each agenda item from a meeting
recording transcript (WebVTT) plus a list of agenda pointers. A field with no evidence is
returned as the string `"Not defined"`.

Built for the faculty-meeting archive in this repo: each `YYYY-MM-DD/` folder holds a `.vtt`
transcript and a polished `Meeting_Minutes_Report….doc` (which is actually HTML).

---

## Installation

There is **nothing to install or build**. The project is plain TypeScript run natively by
Node's type-stripping, with zero npm dependencies.

### Prerequisites

1. **Node.js ≥ 23.6** (Node 24 recommended).
   - Check: `node --version`
   - If missing, install from https://nodejs.org/ or via a version manager (nvm/fnm). No `npm install` is
     ever run in this project.

2. **A local LLM endpoint** — required only for the `local` engine (the default). The
   zero-model `extractive` engine needs nothing beyond Node.
   - **Ollama** (simplest) — install from https://ollama.com/, then pull a model:
     ```bash
     ollama pull qwen2.5:7b-instruct     # recommended starting point (see "Choosing a model")
     # the server then listens on http://127.0.0.1:11434
     ```
   - Any **OpenAI-compatible** server works too: llama.cpp server, LM Studio, vLLM, or a
     pre-existing Ollama instance on another machine (set its `endpoint`).

### Configuring the endpoint

Edit `config.json`:
```json
{
  "engine": "local",
  "local": {
    "endpoint": "http://127.0.0.1:11434/v1",
    "model": "qwen2.5:7b-instruct",
    "temperature": 0,
    "maxTokens": 8192
  }
}
```
`endpoint` is the **base** URL; the app appends `/chat/completions`. For Ollama that is
`http://<host>:11434/v1`.

---

## Running

All commands are run from the project root (`D:\Projects\MoM`).

```bash
# Extract all meetings (default engine = local) -> out/<date>.json
node cli.ts --meeting all --verbose

# A single meeting
node cli.ts --meeting 2026-01-07 --verbose

# Force a specific engine
node cli.ts --meeting all --engine extractive        # no model, offline
node cli.ts --meeting all --engine local

# Point at a different model / server without editing config.json
node cli.ts --meeting 2026-01-07 --engine local \
  --model qwen2.5:7b-instruct --endpoint http://127.0.0.1:11434/v1

# Custom input/output dirs and config file
node cli.ts --meeting all --input-dir D:\Projects\MoM --output-dir out --config config.json
```

| flag            | meaning                                                    | default    |
| --------------- | ---------------------------------------------------------- | ---------- |
| `--meeting`     | a `YYYY-MM-DD` date, or `all`                              | `all`      |
| `--engine`      | `extractive` or `local`                                    | from config|
| `--model`       | override `config.local.model`                              | from config|
| `--endpoint`    | override `config.local.endpoint`                           | from config|
| `--input-dir`   | folder containing the `YYYY-MM-DD` meeting dirs            | from config|
| `--output-dir`  | where `out/*.json` is written                              | `out`      |
| `--config`      | path to the config JSON                                    | `config.json`|
| `--verbose`     | print each item's D/D/R and any per-item error             | off        |

### Web server and HTTP API
```bash
node server.ts                 # -> http://localhost:8000   (PORT=9000 to change the port)
```

**Documentation (production):**
- [`docs/API.md`](docs/API.md) — the **ERP integration guide** (auth, contract, curl/fetch
  examples, error table, timing, retries, versioning)
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — **deploying on the 16 GB host PC** (model
  choice, Ollama, systemd, firewall, Cloudflare tunnel, observability runbook)
- **Interactive API reference (Scalar):** `GET /api/docs` · spec: `GET /swagger.json`
  (`docs/openapi.json`)
- **Observability:** `GET /logs` — the request log (time, calling IP, endpoint, status,
  duration; auto-refreshes) · data: `GET /api/logs` (JSON; key-gated like the API)

**Web page.** Open the URL, upload a `.vtt` transcript and an agenda — the ERP agenda
**CSV** (`id, agenda_head, Attachment, Decision, Discussions, Responsibility, Continue in
further meeting`), a JSON file, or one title per line — and optionally the true minutes for
a side-by-side comparison. Pick the engine / model / endpoint in the page (defaults come
from `config.json`). The per-item D/D/R and a house-style minutes document render in the
browser; the minutes can be downloaded as a `.doc` and the raw JSON response shown/copied.

**`POST /api/v1/minutes`** — the production JSON API the upstream (ERP) software calls.
Send `meetingId`, `meetingDate`, the VTT transcript and the agenda rows (the CSV as JSON
objects); get the **same rows back with `Discussions`, `Decision` and `Responsibility`
filled in**, wrapped in a production envelope (`status`, `requestId`, `engine`, `model`,
`generatedAt`, `processingTimeMs`, `summary`, …). The minutes document is **not** part of
the ERP contract — the web page opts in with `includeMinutesDoc: true`.

```json
// request
{ "meetingId": "MTG-2026-11-26", "meetingDate": "2026-11-26",
  "transcript": "<full VTT text>",
  "agenda": [ { "id": "1339", "agenda_head": "Faculty Accolades", "Attachment": "--" } ] }

// response 200 (abridged — see docs/API.md for the full contract)
{ "status": "success", "requestId": "…", "meetingId": "MTG-2026-11-26",
  "meetingDate": "2026-11-26", "engine": "local", "model": "qwen2.5:7b-instruct",
  "generatedAt": "…", "processingTimeMs": 408612,
  "summary": { "total": 22, "withDiscussion": 22, "withDecision": 13, "withResponsibility": 3 },
  "agenda": [ { "id": "1339", "agenda_head": "Faculty Accolades", "Attachment": "--",
                "Decision": "…", "Discussions": "…", "Responsibility": "…" } ] }
```

**Auth:** one static `X-API-Key` header, set once in the ERP (generate: `openssl rand -hex
32`). Configured in `config.json → server`: `apiKeys` (a list, for rotation) and
`requireApiKey` (off on the LAN, **on through the tunnel**). A wrong key always 401s; a
missing key 401s only when required. Probes and docs routes (`/healthz`, `/readyz`,
`/swagger.json`, `/api/docs`) stay open.

**Errors:** every non-2xx body is `{ "status": "error", "requestId", "meetingId"?,
"error": { "code", "message", "details"? } }` — `400 INVALID_JSON` · `401 UNAUTHORIZED` ·
`413 PAYLOAD_TOO_LARGE` (50 MB cap) · `422 VALIDATION_FAILED` · `404 NOT_FOUND` ·
`405 METHOD_NOT_ALLOWED` · `503 LLM_UNAVAILABLE` (model down, every row errored) ·
`500 INTERNAL`. `X-Request-Id` traces a request end to end (inbound header respected).

**Logging:** every request appends one JSON line to `logs/server.jsonl` (requestId,
meetingId, engine, items, llmMs, status, error) plus a console line for the journal.

**Timing:** the `local` engine streams internally but the response is written when
extraction finishes — a 22-item meeting can take **several minutes to ~15**; use a client
timeout of ≥ 10 minutes. `temperature` 0 makes the call idempotent (safe to retry on
5xx/timeout). Aborting the request aborts the LLM call.

`POST /api/extract` (the original flat `{ vtt, agenda, … }` shape) is kept for
compatibility with the pre-v1 page.

### Tests

```bash
node --test "test/**/*.test.ts"                 # whole suite
node --test test/local.test.ts                  # a single file
node --test "test/**/*.test.ts" --test-name-pattern="parses a JSON"   # one test by name
```

### Evaluation (score against the polished minutes)

```bash
node eval/run.ts                                   # uses config.engine
node eval/run.ts --engine local --model qwen2.5:7b-instruct   # A/B a model
node eval/run.ts --engine extractive               # the no-model baseline
```
Writes `out/<date>[_<engine>].json` (per-item scores) and prints a per-meeting summary:
`located`, `resp match`, `resp recall (assigned N/M)`, and decision/discussion Jaccard.

---

## Inputs (per meeting folder)

- `<recording>.transcript.vtt` — the raw transcript (auto-detected, any `.vtt`).
- Agenda, first match wins:
  1. `agenda.json` — a JSON array of agenda pointer titles, in meeting order:
     ```json
     ["Faculty Accolades", "GDPI (APG)", "PGDM Advisory Board Meeting"]
     ```
  2. an `Agenda ….doc` (HTML) with numbered section titles;
  3. an agenda **CSV** (e.g. the ERP export `meeting_agenda.csv`) — pointers are read from
     the `agenda_head` column, and the Windows-1252 mojibake the export occasionally
     carries is repaired (`src/csv.ts`).

## Outputs

- `out/<YYYY-MM-DD>.json` — the structured result:
  ```json
  { "meetingDate": "2026-01-07", "engine": "local",
    "agenda": [
      { "pointer": "GDPI (APG)",
        "discussion": "...", "decision": "...", "responsibility": "Dr. Arjun Ghatule" }
    ] }
  ```
- `out/<YYYY-MM-DD>[_<engine>].json` — eval scores per meeting.
- Phase 3 adds `Meeting_Minutes_Report <date>.doc` (HTML, matching the existing house style).

## Architecture

```
src/
  vtt.ts        parse WebVTT -> cues (timing, speaker, text)
  slice.ts      map each agenda title -> transcript span (keyword peak + Voronoi carve)
  engines/
    extractive  tier 1: frequency summary + decision markers + responsibility heuristics (no model)
    local       tier 2: local LLM via an OpenAI-compatible /chat/completions endpoint
  agenda.ts     load agenda from agenda.json, else "Agenda ….doc", else the ERP agenda CSV
  csv.ts        CSV parsing (RFC-4180 subset) + Windows-1252 mojibake repair
  logging.ts    one-line-per-request JSONL audit log (logs/server.jsonl)
  postprocess   normalize to "Not defined"; anti-hallucination name guard
  render/       json.ts (structured) + minutes.ts (house-style .doc)
  index.ts      runMeeting()/extractMeeting(): engine -> postprocess -> MeetingResult
  types.ts      shared types (Cue, Transcript, AgendaResult, ExtractionEngine)
eval/           gold.ts (parse the .doc), metrics.ts, run.ts
server.ts       zero-dep web server (page + production v1 API + auth + probes + docs)
web/            the upload page + the Scalar API reference (no build, no external assets
                beyond the Scalar CDN on the docs page)
docs/           API.md (ERP integration guide), DEPLOYMENT.md (16 GB host runbook),
                openapi.json (OpenAPI 3 spec served at /swagger.json)
cli.ts          entry point
config.json     engine + tuning + server (apiKeys / requireApiKey / logDir)
```
`config.json` selects the engine; the `ExtractionEngine` interface is a provider-agnostic
seam so the tiers stay swappable. The `local` engine makes **one call per meeting** (full
transcript + ordered agenda in, one JSON array out) and degrades per-item to `"Not defined"`
with an `error` field if the call fails or returns non-JSON.

## Engine ladder — "needle before sword"

We ship the smallest tier that clears the quality bar, chosen by `eval/run.ts`:
1. **extractive** — no model, no cloud (offline baseline)
2. **local LLM** — Ollama / llama.cpp / LM Studio / vLLM via an OpenAI-compatible endpoint
3. larger local model — only if 1–2 don't clear the bar

### Choosing a model

The task — extracting three short fields from a ~20k-token transcript as strict JSON, without
inventing names — does **not** need a frontier model. 27B is overkill. Candidates, smallest first:

| model                | size (Q4)  | notes                                                                 |
| -------------------- | ---------- | ---------------------------------------------------------------------- |
| **qwen2.5:7b-instruct** | ~4.7 GB  | **Recommended starting point.** Fast, strong JSON extraction.         |
| **qwen3:8b** / `qwen3:4b` | ~5 / 2.5 GB | Newer Qwen3 line; better instruction following. Disable its thinking mode for speed. |
| llama3.1:8b-instruct  | ~4.9 GB  | Solid alternate at the same class.                                    |
| **qwen2.5:14b-instruct** | ~9 GB   | **Fallback** if 7B drops precision on responsibility/decision. 2× slower. |
| mistral-small:24b     | ~14 GB   | Near-7B quality-per-token but heavier; only if the box is beefy.       |

Below ~7B, JSON reliability and the "don't invent names" constraint degrade — avoid ≤3B.

Pick by running the eval, not by size alone:
```bash
node eval/run.ts --engine local --model qwen2.5:7b-instruct
node eval/run.ts --engine local --model qwen3:8b
node eval/run.ts --engine local --model qwen2.5:14b-instruct
```
Ship the smallest model whose `resp recall` and decision/discussion scores match or beat the
current model. A non-reasoning 7B is also far faster per meeting than a reasoning model (no
reasoning-token overhead).

## Config reference

| key                          | default           | meaning                                   |
| ---------------------------- | ----------------- | ----------------------------------------- |
| `engine`                     | `local`           | `extractive` or `local`                   |
| `inputDir`                   | `.`               | folder with the `YYYY-MM-DD` dirs         |
| `outputDir`                  | `out`             | where JSON output is written              |
| `extractive.discussionMaxCues` | `4`             | max cues in an extractive discussion      |
| `slice.threshold` / `.window`| `0.4` / `3`       | extractive span-locating tuning           |
| `local.endpoint`             | —                 | base URL of the `/chat/completions` server|
| `local.model`                | —                 | model name the server expects             |
| `local.temperature`          | `0`               | sampling temperature                      |
| `local.maxTokens`            | `8192`            | completion budget (raise for reasoning models) |
| `local.timeoutMs`            | `300000`          | per-request timeout                       |
| `local.apiKey`               | —                 | bearer key for the model server (Ollama's `OLLAMA_API_KEY`) |
| `server.apiKeys`             | `[]`              | accepted `X-API-Key` values (a list, for zero-downtime rotation) |
| `server.requireApiKey`       | `false`           | `true`: `/api/*` 401s without a key (tunnel mode) |
| `server.logDir`              | `logs`            | where `server.jsonl` is written           |

## Phase 1 results (extractive, scored against the 2 gold minutes)
| meeting    | located | resp recall (assigned) | resp fabricated |
|------------|---------|------------------------|-----------------|
| 2025-12-24 | 75%     | 0/2                    | 0               |
| 2026-01-07 | 100%    | 0/2                    | 0               |

**Honest read.** The no-model tier produces the right *shape* and never invents a name
(precision 100%), but it **cannot reliably extract the responsible person** from disfluent
speech, and its decision/discussion text is coarse (spans sometimes mis-aligned; a few false
"decision" markers). The Jaccard figures (~1%) are a weak proxy — an extractive summary is tiny
relative to a full gold section — so read them as alignment hints, not quality scores.

**Verdict.** The needle is too weak for this task. The local-LLM tier (Phase 2) is the primary
engine; see results below.

## Phase 2 results (local LLM — `qwen3.8:27b-q8_0`, a reasoning model)

Scored against all three polished minutes. The eval now covers 2025-12-24, 2026-01-07, and
2026-03-10 (whose agenda is read from its `Agenda ….doc` when no `agenda.json` is present).

| meeting    | items | located | resp match | resp recall (assigned) | decision J | discussion J |
|------------|-------|---------|-----------|------------------------|------------|--------------|
| 2025-12-24 | 4     | 100%    | 50% (2/4) | 0/2                    | n/a        | 4%           |
| 2026-01-07 | 5     | 100%    | 60% (3/5) | 0/2                    | 2%         | 6%           |
| 2026-03-10 | 12    | 100%    | 42% (5/12)| 0/5                    | 2%         | 8%           |

**Honest read.**
- **Discussion & decision: a real win.** The model reads context, separates decision from
  discussion, and produces clean summaries. (The Jaccard column is a poor proxy — it compares a
  short summary to a long gold section, so low numbers understate quality; read the
  `out/*_minutes.doc` for the actual text.)
- **Responsibility: the weak field, and it's a data limitation, not a model limitation.** The
  polished minutes assign owners by human judgment, but the transcript rarely says "X is
  responsible for Y." In 2026-01-07, "Vandana" never appears in the transcript at all, and
  "Arjun" appears only as "Arjun, sir" (a question to him, not an assignment). The no-hallucination
  prompt therefore (correctly) returns "Not defined" for most owners. `resp match` mostly reflects
  items where the gold assigns *no* owner — the model is getting those right.
- **Grounded next step for responsibility:** several agenda pointers already carry the owner —
  e.g. 2026-03-10's "ACBSP Region 10 Conference 2026 (SN, DR, JT)", "Destination India (AK /
  Jesal)", "Impact 2026 Inauguration (Vijaya Patil & Amey W)". A small post-processing rule — if the
  engine returns "Not defined", lift the owner from the agenda pointer's trailing `(Name)` / `-Name` —
  would recover several without any model change (and never invents a name not in the agenda).

## Assumptions & limitations
- Agenda pointers are **provided** — via `agenda.json` (a JSON array) or, when absent, the numbered
  titles in the folder's `Agenda ….doc` — not detected from the transcript.
- The polished `.doc` is the eval gold; the extractor never reads it (it's the answer key).
- Only 3 meetings exist, so the eval is a smoke test, not a benchmark.
- The polished doc's D/D/R is partly *added structure* not spoken verbatim; the transcript is
  the true source, so some gold content has no transcript basis.
- The local endpoint is typically on a private LAN over plain HTTP with **no auth** — see the
  deployment security notes before exposing it beyond a trusted network.
- Node native type-stripping requires erasable-only TypeScript (no enums, namespaces, or
  parameter properties) and imports that use the explicit `.ts` extension.
