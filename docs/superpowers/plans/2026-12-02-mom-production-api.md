# MoM Production API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (native, sequential — no parallel subagents; the session and the LLM share one model and throttle under concurrent load). Steps use checkbox (`- [ ]`) syntax.

**Goal:** Production-grade `/api/v1/minutes` (envelope, static API-key auth, request logging, readiness probe) with in-repo OpenAPI spec + Scalar docs, plus deployment/API documentation for the 16 GB host PC.

**Architecture:** All HTTP concerns live in `server.ts` (zero-dep node:http); a new `src/logging.ts` provides the JSONL logger; the extraction core (`src/index.ts` → engines) is untouched except an optional Bearer key for the LLM engine. ERP response rows keep CSV column casing; the minutes doc is opt-in (`includeMinutesDoc`) and never part of the ERP contract.

**Tech Stack:** Node ≥ 23.6 native TS type-stripping (erasable-only, `.ts` extensions), zero npm dependencies, OpenAPI 3.1 JSON, user's existing Scalar page (CDN).

**Spec:** `docs/superpowers/specs/2026-12-02-mom-production-api-design.md`

## Global Constraints

- Zero npm dependencies. Repo is **not** a git repo yet — no commit steps; tasks end by running the test suite (or the stated check).
- Erasable-only TypeScript; imports use explicit `.ts` extensions.
- Response rows: keys `Decision` / `Discussions` / `Responsibility` (CSV casing); all input row keys preserved.
- Legacy `POST /api/extract` stays working.
- Throttling discipline: **never** run the 27B extraction concurrently with other session work; it happens once, in the last task.
- Test command: `node --test "test/**/*.test.ts"` (one pre-existing failure expected: `2026-10-03` folder missing).

## Review Focus

1. ERP omits `X-API-Key` with `requireApiKey: true` → `401 UNAUTHORIZED` envelope (Task 2).
2. A *wrong* key sent when not required → still `401` (catches typos; Task 2).
3. LLM down: local engine + **all** rows errored → `503 LLM_UNAVAILABLE`, not a 200 full of errors; partial failure → 200 with per-row `error` (Task 3).
4. Body over the 50 MB cap → `413 PAYLOAD_TOO_LARGE` without buffering the whole body (Task 4).
5. Agenda row without `agenda_head` → `422` with `details` naming `agenda[i]` (Task 3).

---

### Task 1: JSONL request logger

**Files:**
- Create: `src/logging.ts`
- Test: `test/logging.test.ts`

**Interfaces:**
- Produces: `interface RequestLogEntry { ts: string; requestId: string; method: string; path: string; httpStatus: number; ms: number; bytesIn: number; bytesOut: number; meetingId?: string; engine?: string; items?: number; llmMs?: number; error?: string }`; `createRequestLogger(logDir: string): (entry: RequestLogEntry) => void` — creates `logDir` if needed, appends one JSON line per call to `<logDir>/server.jsonl`, **never throws** (a logging failure must not fail a request).

- [ ] **Step 1: Failing test** in `test/logging.test.ts`: (a) logger writes a parseable JSON line containing all entry fields (use `node:fs` mkdtemp dir); (b) creates a nested dir that doesn't exist; (c) does not throw when `logDir` is invalid (e.g. a path under a regular file) — call twice.
- [ ] **Step 2:** Run `node --test test/logging.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Implement `src/logging.ts` (appendFileSync; sync so concurrent requests can't interleave; try/catch swallow).
- [ ] **Step 4:** Run `node --test test/logging.test.ts` → PASS.

### Task 2: Static API-key auth

**Files:**
- Modify: `src/index.ts` (`Config` gains `server?: { apiKeys?: string[]; requireApiKey?: boolean }`)
- Modify: `server.ts`
- Test: `test/server.test.ts`

**Interfaces:**
- Produces: `checkApiKey(req: IncomingMessage, config: Config): "ok" | "missing" | "invalid"` — reads `x-api-key`; no header → `missing`; header not in `config.server.apiKeys` (compare via `crypto.timingSafeEqual`) → `invalid`; match → `ok`. Handler rule: for `/api/*` **except** `/api/docs` and `/swagger.json`: `invalid` → always 401; `missing` → 401 only when `requireApiKey` is true. 401 body: `{ status: "error", requestId, error: { code: "UNAUTHORIZED", message: "A valid X-API-Key is required." } }`.

- [ ] **Step 1: Failing tests** (server.test.ts): `checkApiKey` unit (ok/missing/invalid); handler-level with a stub config `{ server: { apiKeys: ["secret"], requireApiKey: true } }`: no key → 401 envelope; wrong key → 401; right key → not 401; `requireApiKey: false` + no key → not 401; wrong key even when not required → 401; `/` and (once Task 5 lands) `/swagger.json` stay open. Use the existing VTT fixture with `engine: "extractive"`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement `checkApiKey` + handler wiring (401s go through the same error-envelope path as other ApiErrors — give `ApiError` a helper or construct `new ApiError(401, "UNAUTHORIZED", …)`).
- [ ] **Step 4:** Run `node --test test/server.test.ts` → PASS.

### Task 3: Production envelope + contract

**Files:**
- Modify: `server.ts` (`handleMinutesV1`, route)
- Test: `test/server.test.ts` (rewrite the old v1 assertions to the new envelope)

**Interfaces:**
- Produces: `handleMinutesV1(body, baseConfig, signal?, requestId?)` → success payload `{ status: "success", requestId, meetingId, meetingDate, engine, model, generatedAt, processingTimeMs, summary: { total, withDiscussion, withDecision, withResponsibility }, agenda: AgendaRow[], minutesDoc? }`. Rules: `meetingId` required non-empty string; `meetingDate` required non-empty string (else `422 VALIDATION_FAILED`); `model` = effective `local.model` (config or `body.model`) when engine is `local`, else `null`; `minutesDoc` present **only** when `body.includeMinutesDoc === true`; after extraction, if engine is `local` and **every** row has `error` → throw `ApiError(503, "LLM_UNAVAILABLE", "The local LLM endpoint did not return a usable result.")`. Handler: `requestId` = inbound `x-request-id` header else `crypto.randomUUID()`; set `X-Request-Id` response header; error bodies gain `status: "error"`, `requestId`, and `meetingId` when known.

- [ ] **Step 1: Failing tests:** 422 missing `meetingId`; 422 missing `meetingDate`; success envelope shape (assert every top-level key, `summary` counts from a 2-row extractive run, `model === null` for extractive); `minutesDoc` absent by default; present when `includeMinutesDoc: true`; inbound `x-request-id` echoed in payload + response header; 503: engine `local`, `endpoint: "http://127.0.0.1:9/v1"` (instant ECONNREFUSED), model `"m"` → `ApiError` with `status 503, code "LLM_UNAVAILABLE"` and no per-row 200.
- [ ] **Step 2:** Run → FAIL (old shape).
- [ ] **Step 3:** Implement; update the legacy v1 tests in the same file to the new envelope (they asserted `status: "ok"` and top-level `meetingDate`).
- [ ] **Step 4:** Run `node --test test/server.test.ts` → PASS, then the full suite.

### Task 4: Readiness probe, logging wiring, testable body cap

**Files:**
- Modify: `server.ts`
- Test: `test/server.test.ts`

**Interfaces:**
- Produces: `checkLlmHealth(endpoint: string, timeoutMs = 2000): Promise<{ reachable: boolean; pingMs: number }>` — GET `<endpoint>/models` (fetch + AbortController); any 2xx → reachable. `GET /readyz`: engine `extractive` → 200 `{ status: "ready", engine: "extractive" }`; `local` → ping, 200 `{ status: "ready", engine, model, llm: { reachable: true, pingMs } }` or 503 `{ status: "not_ready", reason: "LLM endpoint unreachable at <endpoint>" }`. `readBody(req, limit = MAX_BODY_BYTES)` (exported for tests). Handler: every request appends one `RequestLogEntry` to `createRequestLogger(join(ROOT, "logs"))` — `bytesIn` = body length (0 for GET), `bytesOut` = serialized length, `meetingId/engine/items/llmMs` for minutes calls, `error` code for ApiErrors; console log line kept for the journal.

- [ ] **Step 1: Failing tests:** `checkLlmHealth("http://127.0.0.1:9", 500)` → `{ reachable: false }`; readyz: extractive config → 200 ready; local + dead endpoint → 503 not_ready; `readBody` rejects with `ApiError(413, "PAYLOAD_TOO_LARGE")` when fed >limit bytes (feed a `stream.PassThrough` cast to IncomingMessage, `limit` = 100).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement (log dir overridable via `config.server?.logDir ?? "logs"` for tests).
- [ ] **Step 4:** Run full suite → PASS (except pre-existing 2026-10-03).

### Task 5: OpenAPI spec + user's Scalar page

**Files:**
- Create: `docs/openapi.json`
- Create: `web/scalar.html` (the user's existing page, verbatim: CDN `@scalar/api-reference`, `Scalar.createApiReference("#app", { url: "/swagger.json", theme: "kepler", layout: "modern" })`)
- Modify: `server.ts`
- Test: `test/server.test.ts`

**Interfaces:**
- Produces: `GET /swagger.json` → `docs/openapi.json` (public, no auth); `GET /api/docs` → `web/scalar.html` (public). Spec content: OpenAPI 3.1; `info.title "MoM Minutes API"`, `version "1.0.0"`; security scheme `apiKey` in header `X-API-Key`; `paths`: `POST /api/v1/minutes` (request schema with `meetingId`, `meetingDate`, `transcript`, `agenda` row array, advanced `engine/model/endpoint` + internal `includeMinutesDoc` marked x-internal), responses 200/400/401/413/422/503/500 with the error envelope; `GET /healthz`, `GET /readyz`. Component schemas: `MinutesRequest`, `AgendaRow`, `MinutesResponse`, `Summary`, `ErrorEnvelope`; one worked example each on request/response (use the 2026-11-26 data).

- [ ] **Step 1: Failing tests:** `docs/openapi.json` parses; has `paths["/api/v1/minutes"].post`, `components.securitySchemes.apiKey`, `openapi` starts with "3."; handler: `/swagger.json` → 200 `application/json` and body parses with the same paths; `/api/docs` → 200 text containing `Scalar.createApiReference`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Write the spec + page; add the two routes (public list for auth in Task 2).
- [ ] **Step 4:** Run full suite → PASS.

### Task 6: LLM engine Bearer auth

**Files:**
- Modify: `src/engines/local.ts` (`LocalOpts.apiKey?: string` → add `Authorization: Bearer <apiKey>` header when set)
- Modify: `src/index.ts` (`makeEngine` passes `config.local?.apiKey`)
- Test: `test/local.test.ts`

**Interfaces:**
- Produces: fetch init headers include `Authorization: Bearer <key>` iff `apiKey` set.

- [ ] **Step 1: Failing test:** fake `fetchImpl` capturing `init.headers`; with `apiKey: "k"` → header equals `Bearer k`; without → no `Authorization` key.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.

### Task 7: Page flag, config, comment pass

**Files:**
- Modify: `web/index.html` (add `includeMinutesDoc: true` to the v1 payload — page keeps its doc preview/download)
- Modify: `config.json` (add `"server": { "apiKeys": [], "requireApiKey": false }`)
- Modify: `server.ts`, `src/logging.ts`, `src/csv.ts`, `src/engines/local.ts`, `src/vtt.ts`, `src/slice.ts`, `src/agenda.ts`, `src/postprocess.ts`, `src/render/*.ts` — file-header comment blocks (1–4 lines: purpose, key exports, how it fits) + inline comments only where non-obvious (streaming, mojibake markers, auth, envelope, abort wiring)

- [ ] **Step 1:** Make the changes. **Step 2:** Run full suite → PASS. **Step 3:** `curl` the page and confirm it still loads (server running on 8901).

### Task 8: Documentation

**Files:**
- Create: `docs/API.md` — ERP integration guide: both base URLs (LAN `http://<host-ip>:8000`, tunnel `https://mom-api.nishilvisawadia.com`); one-time auth setup (`openssl rand -hex 32`, `X-API-Key`); full contract; curl + fetch examples; error table; timing (expect up to ~15 min; client timeout ≥ 10 min); retry guidance (temperature 0 → idempotent, retry on 5xx/timeout); versioning policy.
- Create: `docs/DEPLOYMENT.md` — 16 GB host runbook: RAM budget table (qwen2.5:7b-instruct **recommended** ~7 GB total; qwen3:8b no-think alternative; qwen2.5:14b stretch ~12 GB; 27B does not fit); Ubuntu prep; Ollama install + env (`OLLAMA_CONTEXT_LENGTH=32768`, `OLLAMA_MAX_LOADED_MODELS=1`, `OLLAMA_KEEP_ALIVE=5m`, `OLLAMA_API_KEY`); Node ≥ 23.6; `mom-server.service` systemd unit (`Restart=always`); local smoke tests; firewall (only LAN subnet for :8000; :11434 loopback-only); **Cloudflare tunnel** section (cloudflared install/login on zone `nishilvisawadia.com`, named tunnel `mom`, routes `mom-api.…→127.0.0.1:8000`, `ollama.…→127.0.0.1:11434`, enable `requireApiKey: true` once the API route is live); dev-PC config (`endpoint: https://ollama.nishilvisawadia.com/v1` + `local.apiKey`); observability runbook (`journalctl -u mom-server`, `logs/server.jsonl` + logrotate snippet, `free -m`, `ollama ps`, what to drop first under RAM pressure).
- Modify: `README.md` — production section, doc links, architecture tree additions (`src/logging.ts`, `docs/`).

- [ ] **Step 1:** Write both docs. **Step 2:** Update README. **Step 3:** Self-check every command in the docs against this repo's actual file names/flags.

### Task 9: End-to-end verification (LLM run LAST — throttling discipline)

- [ ] **Step 1:** Full test suite green (except pre-existing 2026-10-03).
- [ ] **Step 2:** Restart server (port 8901). Curl matrix: 200 (extractive, assert envelope keys + `X-Request-Id`), 401 (required-key config), 422 (missing meetingId), 404, 405, `/healthz`, `/readyz`, `/swagger.json`, `/api/docs`; confirm `logs/server.jsonl` gained one line per request with correct `requestId`.
- [ ] **Step 3:** Browser: page uploads VTT + CSV, generates (extractive), minutes doc still renders (flag on).
- [ ] **Step 4:** **The single 27B run** via the production envelope (scratch script updated for the new contract: `meetingId`/`meetingDate` required; no `includeMinutesDoc`) → save to `out/2026-11-26_api_response.json`; verify `status: "success"`, summary counts, no `minutesDoc` key.
- [ ] **Step 5:** Security pass: run the local `security-audit` skill against `server.ts` + the docs (auth, header handling, size cap, tunnel notes); fix findings, re-run suite.
