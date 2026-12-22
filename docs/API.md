# MoM Minutes API — ERP Integration Guide

The MoM server extracts **Discussion / Decision / Responsibility** for each agenda item of a
meeting from the recording transcript (WebVTT) plus your agenda rows, and returns your rows
back with the three fields filled in. One request per meeting; one stable endpoint; one
static credential — that is the whole integration.

- **Interactive docs (Scalar):** `https://mom-api.nishilvisawadia.com/api/docs`
  (or `http://<host-ip>:8000/api/docs` on the LAN)
- **Machine-readable spec (OpenAPI 3.1):** `GET /swagger.json`

---

## 1. Base URLs

| path | base URL | auth |
|------|----------|------|
| LAN (ERP on the same network as the host PC) | `http://<host-ip>:8000` | optional — key off by default |
| Cloudflare tunnel (anywhere, HTTPS) | `https://mom-api.nishilvisawadia.com` | **required** |

Both paths hit the same server and the same contract. The tunnel is additive — the LAN path
keeps working either way.

## 2. Authentication (one-time setup)

A single static header: `X-API-Key: <key>`. No per-call flow, no expiry, no tokens to refresh.

**Set it up once** (on the host PC):

```bash
# 1. Generate a key
openssl rand -hex 32
# e.g. 9f2c1a4b8d0e3f6a7c5b9d2e4f1a8c3b6d0e5f7a9c2b4d6e8f0a1c3b5d7e9f2a

# 2. Put it in the server config (server.apiKeys is a LIST — see rotation below)
#    config.json:
#    "server": { "apiKeys": ["9f2c1a4b…"], "requireApiKey": true }

# 3. Restart the server (or `systemctl restart mom-server`)
```

Then in the ERP, set one request header forever: `X-API-Key: 9f2c1a4b…`

- **LAN, `requireApiKey: false`** (default): no key is needed. If you *do* send a key, it
  must still be one of the configured ones — a wrong key always returns `401` (this catches
  copy/paste typos).
- **Tunnel, `requireApiKey: true`**: missing or wrong key → `401 UNAUTHORIZED`.
- **Rotation without downtime:** add the new key to `apiKeys` *before* removing the old one;
  both are accepted at the same time.

## 3. The request

`POST /api/v1/minutes` — `Content-Type: application/json`

```json
{
  "meetingId": "MTG-2026-11-26",
  "meetingDate": "2026-11-26",
  "transcript": "WEBVTT\n\n1\n00:00:00.000 --> 00:00:05.000\nFaculty accolades. …\n",
  "agenda": [
    { "id": "1339", "agenda_head": "Faculty Accolades", "Attachment": "--" },
    { "id": "1343", "agenda_head": "GDPI (APG)", "Attachment": "--" }
  ]
}
```

| field | required | meaning |
|-------|----------|---------|
| `meetingId` | yes | your meeting record id — echoed back so you can match the result |
| `meetingDate` | yes | meeting date (ISO, `YYYY-MM-DD`) — echoed back |
| `transcript` | yes | the full WebVTT text exported by the meeting recorder |
| `agenda` | yes | the `meeting_agenda.csv` rows as JSON objects, in meeting order. Every key you send is **echoed back unchanged**; each row needs a non-empty `agenda_head` |
| `includeMinutesDoc` | no | include the rendered minutes document (`minutesDoc`) in the response. **Defaults to `true`** — send `false` only if you want the raw rows without the document |
| `X-Request-Id` *(header, optional)* | — | your own trace id; echoed in the response header, the payload and the server log. Omit it and the server generates a UUID |

Body limit: **50 MB** (a full meeting transcript is well under 1 MB).

## 4. The response

`200 OK` — `X-Request-Id` in the header:

```json
{
  "status": "success",
  "requestId": "9f1c2e0a-6b4d-4f2e-9c1a-0b3d5e7f9a1c",
  "meetingId": "MTG-2026-11-26",
  "meetingDate": "2026-11-26",
  "engine": "local",
  "model": "qwen3:8b",
  "generatedAt": "2026-12-02T09:30:00.123Z",
  "processingTimeMs": 408612,
  "summary": { "total": 22, "withDiscussion": 22, "withDecision": 13, "withResponsibility": 3 },
  "agenda": [
    {
      "id": "1339",
      "agenda_head": "Faculty Accolades",
      "Attachment": "--",
      "Decision": "Not defined",
      "Discussions": "Faculty accolades were announced; …",
      "Responsibility": "Not defined"
    }
  ],
  "minutesDoc": "<center><strong>Minutes of Faculty Meeting</strong></center><br><br><center><strong>Date: 26-Nov-2026</strong></center>…"
}
```

- Row keys keep **CSV casing** (`Decision`, `Discussions`, `Responsibility`) so the values
  can be written straight back into your columns.
- **`minutesDoc`** is the rendered minutes document for the meeting, in the house style of
  the existing `Meeting_Minutes_Report …` files. It is **included in every response by
  default** (opt out with `"includeMinutesDoc": false`). Two things to know:
  - It is an **HTML string**, not a binary Word file — the house `.doc` minutes are HTML
    files wearing a `.doc` name. Save the string as `Meeting_Minutes_Report 26 Nov 2026.doc`
    and it opens in Word/browsers as-is; or render it directly (iframe `srcdoc`, browser tab).
  - The `agenda` rows remain the machine-readable source of truth; `minutesDoc` is the
    presentation of the same result.
- A field with no evidence in the transcript is the string **`"Not defined"`** — never empty,
  never invented. `summary` counts rows that came back with real content.
- A row the engine could not process carries an extra `error` key while the other rows are
  still fine (the response is 200). If **every** row failed — the model is down — the API
  returns `503 LLM_UNAVAILABLE` instead of a full result.

### Error shape

Every non-2xx response uses the same envelope (plus `X-Request-Id`):

```json
{
  "status": "error",
  "requestId": "9f1c2e0a-6b4d-4f2e-9c1a-0b3d5e7f9a1c",
  "meetingId": "MTG-2026-11-26",
  "error": { "code": "VALIDATION_FAILED", "message": "…", "details": ["agenda[3] has no non-empty agenda_head/title"] }
}
```

| HTTP | code | meaning |
|------|------|---------|
| 400 | `INVALID_JSON` | body is not valid JSON |
| 401 | `UNAUTHORIZED` | no valid `X-API-Key` (tunnel mode; a wrong key always 401s) |
| 413 | `PAYLOAD_TOO_LARGE` | body over 50 MB |
| 422 | `VALIDATION_FAILED` | missing `meetingId`/`meetingDate`/`transcript`/`agenda`, or a row without `agenda_head` — `error.details` names the offenders |
| 503 | `LLM_UNAVAILABLE` | the model endpoint did not return a usable result (it is down) |
| 500 | `INTERNAL` | unexpected server failure |

## 5. Examples

**curl** (LAN, no key required):

```bash
curl -s -X POST http://192.168.1.20:8000/api/v1/minutes \
  -H "Content-Type: application/json" \
  -H "X-Request-Id: ERP-REQ-0001" \
  -d @meeting-request.json
```

**tunnel, with key:**

```bash
curl -s -X POST https://mom-api.nishilvisawadia.com/api/v1/minutes \
  -H "Content-Type: application/json" \
  -H "X-API-Key: 9f2c1a4b…" \
  -H "X-Request-Id: ERP-REQ-0002" \
  -d @meeting-request.json
```

**JavaScript `fetch`:**

```js
const res = await fetch("https://mom-api.nishilvisawadia.com/api/v1/minutes", {
  method: "POST",
  // IMPORTANT: this call takes minutes. Default fetch has no timeout; if your
  // environment adds one, make it >= 10 minutes.
  headers: {
    "Content-Type": "application/json",
    "X-API-Key": process.env.MOM_API_KEY,
    "X-Request-Id": `ERP-${Date.now()}`,
  },
  body: JSON.stringify({ meetingId, meetingDate, transcript, agenda }),
});

const body = await res.json();
if (!res.ok) throw new Error(`${body.error.code}: ${body.error.message}`);

for (const row of body.agenda) {
  writeBackToErp(row.id, row.Discussions, row.Decision, row.Responsibility);
}
// body.minutesDoc — the rendered minutes document (HTML). Save as
// `Meeting_Minutes_Report <D Mon YYYY>.doc` to file it like the existing minutes.
```

## 6. Timing & retries

- This is a CPU-only local-model workload. Processing time depends on transcript size,
  model, context length, and the number of agenda items. Benchmark on your actual meeting
  data; do not assume a fixed 3–6 minute service level.
- The local engine processes one agenda item at a time. For each item it searches the
  full transcript independently and sends up to four relevant, non-overlapping excerpts
  within the configured `maxPassageChars` budget. This supports topics that resume later
  without assigning exclusive spans by agenda order or sending the entire meeting as a
  fallback. An item is marked not found only when no sufficiently relevant evidence exists.
- For a 16 GB CPU-only host, use the documented 8K context / one parallel request profile
  in [LOCAL-OLLAMA.md](LOCAL-OLLAMA.md). A 32K context can exhaust RAM through model and
  KV-cache allocations; monitor `journalctl -u ollama` for OOM kills.
- The server streams from the model internally but writes the HTTP response only when
  extraction finishes — a long silence before the response is normal. Keep the client
  timeout above the longest measured meeting duration.
- Temperature 0 reduces variation but does not make a request idempotent: retries can
  produce different output, and the API does not persist completed jobs or deduplicate
  repeated requests. Reuse `X-Request-Id` for log correlation, not as an idempotency key.
- If the client disconnects before the response completes, the server aborts the in-flight
  extraction. A model service failure stops further agenda requests rather than repeatedly
  hitting an unavailable or restarting Ollama process.

## 7. Operations endpoints (not for the ERP flow)

| endpoint | purpose |
|----------|---------|
| `GET /healthz` | liveness — the process is up (`{ "status": "ok" }`) |
| `GET /readyz` | readiness — for the local engine, pings the model's `/models` endpoint; `503 { "status": "not_ready", reason }` when it cannot reach it |
| `GET /swagger.json` | OpenAPI 3.1 spec |
| `GET /api/docs` | interactive Scalar reference |

## 8. Versioning

- The path is versioned (`/api/v1`). A change that could break existing callers gets a new
  major version (`/api/v2`); `v1` stays served in parallel.
- Additive changes to `v1` (new optional response fields, new error codes) do not bump the
  version — unknown response fields should be ignored by clients.
- The current `v1` contract is stable and in production use; nothing about it is likely to
  change in place.
