# MoM — Faculty Meeting Minutes API

Production-grade minutes extraction for the recurring faculty meetings of a business school
(WeSchool / Welingkar, PMV school). Given a meeting recording transcript (WebVTT) and the
agenda, it fills in **Discussion / Decision / Responsibility** for every agenda item and
renders a polished house-style minutes document. A field with no transcript evidence is
returned as `"Not defined"` — the engine is never allowed to invent names or decisions.

**Zero npm dependencies.** Plain TypeScript run natively by Node ≥23.6 type-stripping — no
build step, no `node_modules`. The `local` engine makes **one LLM call per meeting** (full
transcript + ordered agenda in, one strict-JSON array out) to any OpenAI-compatible endpoint
(Ollama, llama.cpp server, LM Studio, vLLm); a zero-model `extractive` engine works fully
offline as the baseline.

## What ships (and what stays local)

The **commit is the production set** — what the host PC server runs.

| ships in the commit | stays local (gitignored) |
| --- | --- |
| `server.ts`, `src/`, `web/` — API server + web pages | `YYYY-MM-DD/` meeting folders (transcripts, agendas, polished minutes) |
| `cli.ts` — batch processing of meeting folders | `logs/`, `out/`, `scratch/` — runtime output |
| `docs/` — ERP integration guide, deployment runbook, OpenAPI 3 spec | `.claude/`, `docs/superpowers/` — dev artifacts |
| `test/`, `eval/`, `config.json`, `package.json` | |

The local meeting folders (one per meeting, named `YYYY-MM-DD`) still feed `cli.ts` and
`eval/` and remain the reference for the house style. Each holds the raw WebVTT transcript
and a polished `Meeting_Minutes_Report….doc` — **an HTML file despite the `.doc` extension**
(edit as text/HTML; never run it through a binary Word toolchain).

## Quickstart

```bash
node --version        # must be >= 23.6 (Node 24 recommended)
node server.ts        # -> http://localhost:8000   (PORT=9000 to change)
```

On startup the server prints every open endpoint with the machine's LAN URLs — hit each one
from another machine on the network to verify. No installation, no build, no `npm install`.

| Method | Path | Purpose | Auth |
| --- | --- | --- | --- |
| `GET` | `/` | manual-upload web page | open |
| `GET` | `/healthz` | liveness probe | open |
| `GET` | `/readyz` | readiness probe (pings the LLM) | open |
| `GET` | `/logs` | observability page (request log + endpoint reference) | open |
| `GET` | `/api/logs` | recent request log as JSON (`?limit=100…1000`) | key when required |
| `GET` | `/swagger.json` | OpenAPI 3 spec (`docs/openapi.json`) | open |
| `GET` | `/api/docs` | Scalar API reference | open |
| `POST` | `/api/v1/minutes` | **production minutes API** (the ERP calls this) | key when required |
| `POST` | `/api/extract` | legacy flat endpoint (pre-v1, kept for compatibility) | key when required |

"Key when required" = when `server.requireApiKey` is `true` (tunnel mode); on the LAN the
API is open by design.

## The production API — `POST /api/v1/minutes`

Send `meetingId`, `meetingDate`, the VTT transcript and the agenda rows; get the **same rows
back with `Discussions`, `Decision` and `Responsibility` filled in**, wrapped in a production
envelope.

```json
// request
{ "meetingId": "MTG-2026-11-26", "meetingDate": "2026-11-26",
  "transcript": "<full VTT text>",
  "agenda": [ { "id": "1339", "agenda_head": "Faculty Accolades", "Attachment": "--" } ] }

// response 200 (abridged — the full contract lives in docs/API.md)
{ "status": "success", "requestId": "…", "meetingId": "MTG-2026-11-26",
  "meetingDate": "2026-11-26", "engine": "local", "model": "qwen2.5:7b-instruct",
  "generatedAt": "…", "processingTimeMs": 408612,
  "summary": { "total": 22, "withDiscussion": 22, "withDecision": 13, "withResponsibility": 3 },
  "agenda": [ { "id": "1339", "agenda_head": "Faculty Accolades", "Attachment": "--",
                "Decision": "…", "Discussions": "…", "Responsibility": "…" } ],
  "minutesDoc": "<center><strong>Minutes of Faculty Meeting</strong></center>…" }
```

- The agenda accepts ERP row objects, title strings, a JSON array, one title per line, or raw
  ERP CSV text. `engine`, `model`, `endpoint` may override the config per request.
- The response carries the rendered minutes document in **`minutesDoc`** (HTML, house style —
  save as `<name>.doc` to file it) **by default**; send `"includeMinutesDoc": false` to get
  only the rows.
- **Errors:** every non-2xx body is `{ "status": "error", "requestId", "meetingId"?,
  "error": { "code", "message", "details"? } }` — `400 INVALID_JSON` · `401 UNAUTHORIZED` ·
  `413 PAYLOAD_TOO_LARGE` (50 MB cap) · `422 VALIDATION_FAILED` · `404 NOT_FOUND` ·
  `405 METHOD_NOT_ALLOWED` · `503 LLM_UNAVAILABLE` (model down; every row errored) ·
  `500 INTERNAL`.
- **Tracing:** inbound `X-Request-Id` is respected (safe charset) and echoed in the response,
  the log line, and the ERP's own logs; otherwise a uuid is minted.
- **Timing:** a 22-item meeting can take several minutes to ~15; use a client timeout of
  ≥ 10 minutes. `temperature` 0 makes the call idempotent (safe to retry on 5xx/timeout).
  Aborting the request aborts the in-flight LLM call (it does not keep generating).

## Auth — static `X-API-Key`

One header, set once in the ERP (generate: `openssl rand -hex 32`). Configured under
`config.json → server`: `apiKeys` (a list, for zero-downtime rotation) and `requireApiKey`.

- **LAN mode** (`requireApiKey: false`): the key is optional — the LAN is the trust domain
  and the host firewall (ufw) decides who reaches port 8000.
- **Tunnel mode** (`requireApiKey: true`): every `/api/*` route (except the public docs)
  401s without a valid key. A **wrong key always 401s** (a typo or an attack, never a
  legitimate no-auth call); a missing key 401s only when required.
- Comparison is constant-time. Probes and docs (`/healthz`, `/readyz`, `/swagger.json`,
  `/api/docs`) stay open so monitoring and humans always work.

## Observability

- **`GET /logs`** — the observability page: an endpoint reference (method, path, purpose,
  auth) plus a live request log — **time, calling IP, method, path, status, duration,
  bytes in/out, meeting, engine, items, error** — auto-refreshing every 5 s. The calling IP
  is the socket peer; through the Cloudflare tunnel (same host) the `cf-connecting-ip`
  header is honored so the log shows the real client.
- **`GET /api/logs?limit=N`** — the same data as JSON (key-gated like the API).
- **`logs/server.jsonl`** — one JSON line per request (append-only, never fails the
  request), rotated by logrotate on the host. Plain console lines feed `journalctl`.

## The web page — `GET /`

Upload a `.vtt` transcript and an agenda — the ERP agenda **CSV** (`id, agenda_head, …`), a
JSON file, or one title per line — and optionally the true minutes for a side-by-side
comparison. Pick engine / model / endpoint in the page (defaults from `config.json`). The
per-item D/D/R and the house-style minutes document render in the browser; the minutes can
be downloaded as a `.doc`, and the raw JSON response shown and copied.

## CLI — batch processing

```bash
node cli.ts --meeting all --verbose              # all local meeting folders
node cli.ts --meeting 2026-01-07 --verbose       # one meeting
node cli.ts --meeting all --engine extractive    # no model, fully offline
node cli.ts --meeting 2026-01-07 --engine local \
  --model qwen2.5:7b-instruct --endpoint http://127.0.0.1:11434/v1
```

| flag | meaning | default |
| --- | --- | --- |
| `--meeting` | a `YYYY-MM-DD` date, or `all` | `all` |
| `--engine` | `extractive` or `local` | from config |
| `--model` / `--endpoint` | override `config.local.*` | from config |
| `--input-dir` / `--output-dir` | meeting folders / where `*.json` is written | `.` / `out` |
| `--config` | path to the config JSON | `config.json` |
| `--verbose` | print each item's D/D/R and any per-item error | off |

Per meeting, the agenda is `agenda.json` (a JSON array of titles) → `Agenda ….doc` (numbered
section titles) → any agenda **CSV** (pointers from the `agenda_head` column, with
Windows-1252 mojibake repair), first match wins.

## Tests and evaluation

```bash
node --test "test/**/*.test.ts"      # whole suite (no dependencies)
node --test test/local.test.ts       # a single file

node eval/run.ts --engine local --model qwen2.5:7b-instruct   # A/B a model
node eval/run.ts --engine extractive                          # the no-model baseline
```

The eval scores every engine run against the polished minutes (the gold) and prints
`located`, `resp match`, `resp recall (assigned N/M)`, and decision/discussion Jaccard per
meeting.

### Choosing a model

The task — three short fields from a transcript as strict JSON, without inventing names —
does **not** need a frontier model. The local engine runs in **per-item mode**
(`local.perItem: true`): one bounded call per agenda item over up to four independently retrieved transcript excerpts
(~1–3k tokens in, ~150 out), so even a 4–8B model on a CPU box stays fast, and the 8k
context window is the whole KV budget. The server always sends `reasoning_effort: "none"`,
so a qwen3 model's thinking mode never runs (on a CPU host that hidden trace is where tens
of minutes go).

| model | size (Q4) | notes |
| --- | --- | --- |
| **qwen3:8b** | ~5 GB | **Recommended for the production host.** Best instruction following at production size; thinking auto-disabled by the server. |
| **qwen2.5:7b-instruct** | ~4.7 GB | Solid alternative; slightly weaker on the decision/responsibility rules. |
| **qwen3:4b** / llama3.1:8b-instruct | ~2.5 / ~4.9 GB | 4b only as a last resort on a weak box; llama 8b is a same-class alternate. |
| **qwen2.5:14b-instruct** | ~9 GB | **Fallback** if the eval says precision needs it. ~2× slower on CPU. |
| mistral-small:24b | ~14 GB | Heavier; only if the box is beefy. |

Below ~7B, JSON reliability and the "don't invent names" constraint degrade even with
per-item prompts. Pick by running the eval, not by size alone.

**Quality notes (measured, all three gold meetings):** discussion and decision extraction is
a real win of the local-LLM tier — the model reads context and separates decision from
discussion cleanly. **Responsibility is the weak field, and it is a data limitation, not a
model one**: the polished minutes assign owners by human judgment, but the transcript rarely
says "X is responsible for Y" — so the no-hallucination guard (a name must actually appear
in the transcript) mostly returns `"Not defined"` there. Several agenda pointers already
carry the owner in a trailing `(Name)`; lifting it there is the grounded follow-up.

## Config reference — `config.json`

| key | default | meaning |
| --- | --- | --- |
| `engine` | `local` | `extractive` or `local` |
| `inputDir` / `outputDir` | `.` / `out` | CLI meeting folders / JSON output |
| `extractive.discussionMaxCues` | `4` | max cues in an extractive discussion |
| `slice.threshold` / `.window` | `0.4` / `3` | extractive span tuning; local LLM retrieval uses independent multi-passage evidence matching |
| `local.endpoint` | — | base URL of the `/chat/completions` server |
| `local.model` | — | model name the server expects |
| `local.temperature` | `0` | sampling temperature |
| `local.perItem` | `false` | one LLM call per agenda item over up to four bounded, independently retrieved excerpts — **recommended** for 4–8B models on CPU hosts; unmatched items are marked not found rather than sending the full transcript |
| `local.maxTokens` | `8192` | completion budget, whole-meeting mode (raise for reasoning models) |
| `local.maxTokensItem` | `768` | completion budget per call in per-item mode (the engine enforces a 768-token minimum for detailed minutes) |
| `local.timeoutMs` | `300000` | per-request timeout (per call in per-item mode) |
| `local.apiKey` | — | bearer key for the model server (Ollama's `OLLAMA_API_KEY`) |
| `server.apiKeys` | `[]` | accepted `X-API-Key` values (a list, for rotation) |
| `server.requireApiKey` | `false` | `true`: `/api/*` 401s without a key (tunnel mode) |
| `server.logDir` | `logs` | where `server.jsonl` is written |

## Deployment and documentation

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — **deploying on the 16 GB host PC**: model
  choice, Ollama, systemd, firewall (LAN open, Ollama loopback-only), Cloudflare tunnel
  (`mom-api.` + `ollama.` routes, `requireApiKey: true` when live), observability runbook,
  log rotation, upgrade procedure, first-boot checklist.
- [`docs/API.md`](docs/API.md) — the **ERP integration guide**: auth, contract, curl/fetch
  examples, error table, timing, retries, versioning.
- Live: `GET /api/docs` (Scalar reference) · `GET /swagger.json` (spec) · `GET /logs`
  (observability).

## Architecture

```
server.ts       zero-dep HTTP layer: routing, auth gate, body cap, request-id, probes,
                static pages, the JSONL audit line, error translation
src/minutes.ts  the minutes API contract, independent of HTTP: the v1 envelope + agenda
                normalizer + the legacy extract handler (deep module — the server never
                sees agenda shapes)
src/
  vtt.ts        parse WebVTT -> cues (timing, speaker, text)
  slice.ts      extractive span mapping + independent multi-passage local-LLM retrieval
  engines/
    extractive  tier 1: frequency summary + decision markers + responsibility heuristics
    local       tier 2: local LLM via an OpenAI-compatible /chat/completions endpoint
  agenda.ts     load agenda from agenda.json, else "Agenda ….doc", else the ERP agenda CSV
  csv.ts        CSV parsing (RFC-4180 subset) + Windows-1252 mojibake repair
  logging.ts    one-line-per-request JSONL audit log (logs/server.jsonl)
  postprocess   normalize to "Not defined"; anti-hallucination name guard
  render/       json.ts (structured) + minutes.ts (house-style .doc, HTML)
  index.ts      runMeeting()/extractMeeting(): engine -> postprocess -> MeetingResult
  types.ts      shared types (Cue, Transcript, AgendaResult, ExtractionEngine)
web/            index.html (upload page) · logs.html (observability) · scalar.html (docs)
eval/           gold.ts (parse the polished .doc), metrics.ts, run.ts
docs/           API.md, DEPLOYMENT.md, openapi.json
cli.ts          batch entry point
config.json     engine + tuning + server (apiKeys / requireApiKey / logDir)
```

`config.json` selects the engine; the `ExtractionEngine` interface is a provider-agnostic
seam so the tiers stay swappable. The `local` engine degrades per-item to `"Not defined"`
with an `error` field if the call fails or returns non-JSON; if **every** row errored, the
API reports `503 LLM_UNAVAILABLE` instead of a 200 full of errors.

## Assumptions and limitations

- Agenda pointers are **provided** (file or API), not detected from the transcript.
- The polished `.doc` is the eval gold; the extractor never reads it (it's the answer key).
- Only a handful of meetings exist, so the eval is a smoke test, not a benchmark.
- The deployment posture (LAN open, key required through the tunnel, Ollama loopback-only)
  lives in [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — read it before exposing the server
  beyond a trusted network.
- Node native type-stripping requires erasable-only TypeScript (no enums, namespaces, or
  parameter properties) and imports with the explicit `.ts` extension.
