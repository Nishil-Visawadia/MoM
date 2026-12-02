# MoM — production API, documentation, and deployment design

## Intent

Make this repo a **production-grade project** for a 16 GB Ubuntu host PC that will run the
extractor + a local LLM permanently, serve the business's ERP system over HTTP, and stay
reachable from the (externally-located) dev PC via a Cloudflare tunnel. The ERP integrates
once and never again: a stable contract, one static credential, no per-call ceremony.

Approved in conversation (2026-12-02) on top of the v1 work:
- the **ERP response must NOT contain the minutes doc**; the manual-upload web page is the
  only consumer of it (opt-in flag, not part of the documented ERP contract).
- **every request is logged** (structured JSON lines) so the host PC's activity is auditable.
- **auth is decided by us, but must be cheap for the ERP** → one static API key, optional on
  the LAN, required through the tunnel.
- **both access paths**: ERP on the same LAN calls the host directly; the tunnel exists so
  the dev PC (and optionally remote ERP traffic) can reach the API and the LLM.
- **dev PC workflow**: dev PC points at the host's 7B through the tunnel for production
  parity; 192.168.1.16's 27B stays for high-quality A/B evals.
- tunnel zone: **nishilvisawadia.com** (routes: `mom-api.…` → `:8000`, `ollama.…` → `:11434`).

## Goals / non-goals

**Goals:** production request/response envelope; static API-key auth; OpenAPI 3 spec +
Scalar reference in-repo and served at `/api/docs`; ERP integration guide; deployment guide
(Ollama + systemd + RAM budget + model recommendation + Cloudflare tunnel + security);
structured request logging; liveness/readiness probes; clean commented code; all green tests.

**Non-goals (next phase, explicitly deferred):** observability dashboard UI; GitHub Actions
CI/CD; database/persistence; per-tenant multi-tenancy; auth beyond a static key.

## Constraints

- Zero npm dependencies; Node ≥ 23.6 type-stripping (erasable-only TS, `.ts` import
  extensions).
- 16 GB RAM, Ubuntu uses ~2.6 GB → the LLM must be ≤ ~8 GB resident incl. context.
- LLM and server on the same machine → `http://127.0.0.1:11434/v1` internally.
- The Cloudflare MCP session is **read-only** (zone.read) — tunnel creation is documented
  as manual steps on the host PC, not performed here.

## API contract (`POST /api/v1/minutes`) — evolved in place, pre-production

Request (ERP contract):

```json
{
  "meetingId": "MTG-2026-11-26",          // required — ERP's meeting record id, echoed back
  "meetingDate": "2026-11-26",             // required — ISO date
  "transcript": "<full VTT text>",         // required
  "agenda": [                              // required — the CSV's rows (JSON objects);
    { "id": "1339",                        //     pointer read from agenda_head; any other
      "agenda_head": "Faculty Accolades",  //     columns (Attachment, …) are echoed back
      "Attachment": "--" }                 //     unchanged
  ],
  "includeMinutesDoc": false               // internal flag (web page only) — NOT documented
}                                          //     for the ERP; default false
```

`engine` / `model` / `endpoint` overrides remain available for operations but are **not part
of the documented ERP contract** (they appear in the spec as a collapsed "advanced" group).

Response `200`:

```json
{
  "status": "success",
  "requestId": "9f1c…",                    // uuid, also in X-Request-Id response header
  "meetingId": "MTG-2026-11-26",
  "meetingDate": "2026-11-26",
  "engine": "local",
  "model": "qwen2.5:7b-instruct",
  "generatedAt": "2026-12-02T09:30:00.123Z",
  "processingTimeMs": 408612,
  "summary": { "total": 22, "withDiscussion": 22, "withDecision": 13, "withResponsibility": 3 },
  "agenda": [
    { "id": "1339", "agenda_head": "Faculty Accolades", "Attachment": "--",
      "Decision": "…|Not defined", "Discussions": "…|Not defined",
      "Responsibility": "…|Not defined" }
  ]
}
```

Row keys use the **CSV column casing** (`Decision` / `Discussions` / `Responsibility`) so the
ERP can write the values back into its own columns. A row the engine failed carries an
`error` key. `minutesDoc` appears **only** when `includeMinutesDoc: true`.

Errors — every non-2xx body has the same shape (plus `X-Request-Id`):

```json
{ "status": "error", "requestId": "…", "meetingId": "…",
  "error": { "code": "VALIDATION_FAILED", "message": "…", "details": ["agenda[3] …"] } }
```

Codes / HTTP: `400 INVALID_JSON` · `401 UNAUTHORIZED` · `413 PAYLOAD_TOO_LARGE` ·
`422 VALIDATION_FAILED` · `404 NOT_FOUND` · `405 METHOD_NOT_ALLOWED` ·
`503 LLM_UNAVAILABLE` (local engine and **every** row errored — i.e. the model is down;
partial failures stay 200 with per-row `error`) · `500 INTERNAL`.

**Auth.** `config.json` gains `server: { apiKeys: ["<hex>"], requireApiKey: false }`.
Requests may send `X-API-Key: <key>`. When `requireApiKey` is true (tunnel exposure) a
missing/invalid key → `401 UNAUTHORIZED`; when false (LAN-only) a valid key is accepted but
not required. Multiple keys are supported for zero-downtime rotation. Generation:
`openssl rand -hex 32`. No per-call flow, no expiry — the ERP sets one header forever.

**Health probes.**
- `GET /healthz` → `200 { "status": "ok" }` — fast liveness, no dependencies.
- `GET /readyz` → `200 { "status": "ready", engine, model, llm: { "reachable": true, "pingMs": 41 } }`
  or `503 { "status": "not_ready", "reason": "…" }` — when the engine is `local`, pings the
  LLM's `/models` with a 2 s timeout. Powers monitoring and the later dashboard.

**Logging.** `logs/server.jsonl`, one line per HTTP request:
`{ ts, requestId, method, path, httpStatus, ms, bytesIn, bytesOut, meetingId?, engine?, items?, llmMs?, error? }`.
Written synchronously enough for an audit trail (best-effort — a log failure never fails the
request). Console output kept for the systemd journal. Log rotation: logrotate snippet in the
deployment doc.

## API documentation (in repo + served)

- `docs/openapi.json` — OpenAPI 3 spec: auth scheme (`apiKey` in `X-API-Key`), the three
  endpoints, full schemas, error envelope, worked examples. JSON (not YAML) so it is
  machine-checkable with zero dependencies.
- `GET /api/openapi.json` serves the spec; `GET /api/docs` serves **Scalar**
  (`@scalar/api-reference`, embedded via CDN — keeps the zero-npm rule; the deployment doc
  notes the two files to self-host if the host PC is ever offline).
- `docs/API.md` — the ERP integration guide: base URLs (LAN + tunnel), one-time auth setup,
  full request/response contract, curl + fetch examples, error table, timing & client-timeout
  guidance (≥ 10 min), retry/idempotency notes (temperature 0 → same input, same result;
  safe to retry on 5xx/timeout), versioning policy.
- README links everything and updates the architecture section.

## Deployment (documented in `docs/DEPLOYMENT.md`)

Target: 16 GB Ubuntu host PC, permanent uptime, Ollama + this server on the same box
(talking over `127.0.0.1`).

**Model recommendation (the core of the RAM budget):**

| model (Q4)          | weights | +32k ctx KV | total ≈ | verdict on 16 GB (≈13.4 GB usable) |
|---------------------|---------|-------------|---------|-------------------------------------|
| **qwen2.5:7b-instruct** | ~4.7 GB | ~1.5 GB   | ~7 GB   | **Recommended** — comfortable, headroom for OS + Node + spikes |
| qwen3:8b (no_think) | ~5 GB   | ~1.5 GB     | ~7.5 GB | Equal-size quality alternative (better instruction following; disable thinking) |
| qwen2.5:14b-instruct| ~9 GB   | ~2.5 GB     | ~12 GB  | Stretch only — fits but leaves ~1 GB; CPU-speed penalty, context risk |
| qwen3.8:27b (dev PC)| ~29 GB  | —           | —       | **Does not fit** — dev/eval box only |

Settings: `OLLAMA_CONTEXT_LENGTH=32768`, `OLLAMA_MAX_LOADED_MODELS=1`, `OLLAMA_KEEP_ALIVE=5m`
(so the model unloads when idle), `OLLAMA_API_KEY=<hex>` (enforced once the tunnel is on).
Node server ≈ 150 MB. Steady-state ≈ 8 GB, ~5 GB headroom. A `free -m` check and
`ollama ps` go in the runbook; an OOM warning explains what to drop first (context length,
then model size).

**Process supervision:** systemd unit for the server (`/etc/systemd/system/mom-server.service`,
`Restart=always`); Ollama ships its own unit. `journalctl -u mom-server` for live logs.

**Cloudflare tunnel (host PC → out, no inbound ports opened):**
1. install `cloudflared`, `cloudflared tunnel login` (account `nmvisawadia@gmail.com`,
   zone `nishilvisawadia.com`);
2. named tunnel `mom` with routes `mom-api.nishilvisawadia.com → http://127.0.0.1:8000`
   and `ollama.nishilvisawadia.com → http://127.0.0.1:11434`;
3. enable **requireApiKey: true** when the API route is live (401 without the key);
   dev PC uses the Ollama route with its `Authorization: Bearer <OLLAMA_API_KEY>` header
   (config `local.apiKey` — small engine addition this pass).
Security notes: HTTPS everywhere, key never in the URL, rotate by adding a new key before
dropping the old, the tunnel is an *additive* path (LAN direct keeps working).

**Code changes**

- `server.ts` — envelope builders, `meetingId`/`meetingDate` required, `includeMinutesDoc`
  flag, API-key middleware, `/readyz`, `503 LLM_UNAVAILABLE` on total LLM failure,
  `X-Request-Id`, serve `/api/docs` + `/api/openapi.json`.
- `src/logging.ts` (new) — JSONL request logger (dir overridable for tests).
- `src/engines/local.ts` — optional `apiKey` → `Authorization: Bearer` header.
- `src/index.ts` — `Config` gains `server` and `local.apiKey`.
- `web/index.html` — sends `includeMinutesDoc: true`; page otherwise unchanged.
- `config.json` — `server` block, `local.apiKey` placeholder.
- **Comments** — every file gets a proper header (purpose, inputs, how it fits) and inline
  comments on non-obvious logic (streaming, mojibake repair, auth, envelope).
- **Tests** — envelope shape, 401 paths, readyz (injected fetch), 503 all-rows-errored,
  `includeMinutesDoc` on/off, logger writes/rotates to a temp dir, engine sends the Bearer
  header. Full suite stays green.

## Verification plan

1. `node --test` suite green (except the pre-existing missing `2026-10-03` folder test —
   flagged, not silently fixed).
2. Live: curl matrix (200/401/413/422/404/405/503), `/healthz`, `/readyz`, `/api/docs`,
   `/api/openapi.json`; JSON-lines land in `logs/server.jsonl`.
3. Browser: page uploads VTT + CSV, generates, still renders the minutes doc (flag on).
4. One real LLM run through the **new envelope** (27B dev endpoint) → saved to
   `out/2026-11-26_api_response.json` for the record.
5. `docs/openapi.json` parses; Scalar page renders the spec in a browser.

## Resolved during builder check (2026-12-02)

1. **readyz boundary** — readiness = LLM `/models` reachable (2 s timeout). Ollama down →
   `503 not_ready`. Whether the *model* is loaded is deliberately out of scope (loading is
   Ollama's job; `/models` still answers while a model loads).
2. **X-Request-Id** — respect an inbound `X-Request-Id` header if present (so the ERP's own
   trace ids flow through the log), else generate a uuid. Always echoed in the response header.
3. **`model` in the envelope** — the effective `local.model` (config value or the request
   override) when the engine is `local`; `null` for `extractive`.
4. **Scalar offline** — *vendor* the two `@scalar/api-reference` dist files under `web/vendor/`
   and serve `/api/docs` from them. No CDN dependency in production; the CDN is only a
   convenience for local development. (Better default for a LAN host PC.)
5. **503 detection with zero rows** — cannot occur: `agenda` with zero usable rows is
   already rejected with `422` before extraction, so "every row errored" always means
   ≥1 row actually ran and failed.

## Risks / watch-outs

- Scalar via CDN needs internet on the host PC — documented self-host fallback.
- 7B quality on responsibility extraction is the weakest field (known from the README's
  Phase 2 notes); the eval suite exists to A/B 7B vs 8B before the ERP goes live.
- A long generation holds the model; the 503/200 rule must be tested both ways.
