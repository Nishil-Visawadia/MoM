import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, request } from "node:http";
import { readFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkApiKey,
  checkLlmHealth,
  handler,
  readBody,
  clientIp,
  readLogTail,
  routeBanner,
} from "../server.ts";
import {
  ApiError,
  fillAgendaRow,
  handleExtract,
  handleMinutesV1,
  normalizeAgenda,
  parseAgenda,
  pointerOfRow,
} from "../src/minutes.ts";
import type { Config } from "../src/index.ts";

// Minimal fakes for calling the HTTP handler in-process (no real sockets).
function fakeReq(
  method: string,
  url: string,
  body?: string,
  headers: Record<string, string> = {},
): unknown {
  const req = new EventEmitter() as Record<string, unknown> & { emit: (ev: string, ...args: unknown[]) => boolean };
  req.method = method;
  req.url = url;
  req.headers = headers;
  setTimeout(() => {
    if (body !== undefined) req.emit("data", Buffer.from(body));
    req.emit("end");
  }, 0);
  return req;
}

function fakeRes(): { res: unknown; result: { status: number; headers: Record<string, string>; body: string } } {
  const result = { status: 0, headers: {} as Record<string, string>, body: "" };
  const res = {
    setHeader: (k: string, v: string) => {
      result.headers[k.toLowerCase()] = v;
    },
    writeHead: (status: number, headers: Record<string, string> = {}) => {
      result.status = status;
      for (const [k, v] of Object.entries(headers)) result.headers[k.toLowerCase()] = String(v);
    },
    end: (b?: string) => {
      result.body = b ?? "";
    },
  };
  return { res, result };
}

const VTT = `WEBVTT

1
00:00:00.000 --> 00:00:05.000
Faculty accolades. Dr. Arjun Ghatule was felicitated for research points.

2
00:00:05.000 --> 00:00:10.000
The GDPI process. Responsibility is given to Dr. Arjun Ghatule.
`;

test("handleExtract runs the extractive engine on in-memory VTT + agenda", async () => {
  const out = await handleExtract({ vtt: VTT, agenda: ["Faculty Accolades", "GDPI (APG)"] }, { engine: "extractive" });
  assert.equal(out.result.agenda.length, 2);
  assert.equal(out.result.engine, "extractive");
  assert.match(out.minutesDoc, /Minutes of Faculty Meeting/);
  assert.match(out.minutesDoc, /GDPI \(APG\)/);
});

test("handleExtract rejects a missing transcript", async () => {
  await assert.rejects(handleExtract({ vtt: "", agenda: ["A"] }, { engine: "extractive" }), /Transcript/);
});

test("handleExtract rejects a missing agenda", async () => {
  await assert.rejects(handleExtract({ vtt: VTT, agenda: [] }, { engine: "extractive" }), /Agenda/);
});

test("parseAgenda accepts a JSON array, JSON string, and one-per-line text", () => {
  assert.deepEqual(parseAgenda(["A", "B"]), ["A", "B"]);
  assert.deepEqual(parseAgenda('["A", "B"]'), ["A", "B"]);
  assert.deepEqual(parseAgenda("1. A\n2) B\nC"), ["A", "B", "C"]);
  assert.deepEqual(parseAgenda(""), []);
});

test("parseAgenda normalizes raw ERP CSV text through the shared normalizer", () => {
  // one implementation of agenda parsing: the legacy endpoint must accept the
  // same CSV text the v1 endpoint does (same rows, same pointer column)
  const csv = "id,agenda_head,Decision\r\n1339,Faculty Accolades,\r\n1348,GDPI (APG),\r\n";
  assert.deepEqual(parseAgenda(csv), ["Faculty Accolades", "GDPI (APG)"]);
});

// ---- v1 API ----------------------------------------------------------------

function erpRow(id: string, head: string) {
  return {
    id,
    agenda_head: head,
    Attachment: "--",
    Decision: "",
    Discussions: "",
    Responsibility: "",
    "Continue in further meeting": "",
  };
}

const V1_REQ = { meetingId: "MTG-2026-11-26", meetingDate: "2026-11-26" };

test("handleMinutesV1 returns the production envelope", async () => {
  const rows = [erpRow("1339", "Faculty Accolades"), erpRow("1343", "GDPI (APG)")];
  const out = await handleMinutesV1(
    { ...V1_REQ, transcript: VTT, agenda: rows, engine: "extractive" },
    {},
    undefined,
    "req-fixed",
  );
  // every top-level key, in the documented order-independent shape
  for (const k of [
    "status", "requestId", "meetingId", "meetingDate", "engine", "model",
    "generatedAt", "processingTimeMs", "summary", "agenda",
  ]) assert.ok(k in out, `envelope missing key: ${k}`);
  assert.equal(out.status, "success");
  assert.equal(out.requestId, "req-fixed");
  assert.equal(out.meetingId, "MTG-2026-11-26");
  assert.equal(out.meetingDate, "2026-11-26");
  assert.equal(out.engine, "extractive");
  assert.equal(out.model, null); // no model for the extractive engine
  assert.match(out.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  assert.ok(out.processingTimeMs >= 0);
  // summary counts from the 2-row extractive run. Exact with*-counts are
  // engine-dependent: for this fixture the "GDPI (APG)" row is not located, so
  // its fields are "Not defined" and only row 1 counts.
  assert.equal(out.summary.total, 2);
  assert.ok(out.summary.withDiscussion >= 1 && out.summary.withDiscussion <= 2);
  assert.ok(out.summary.withDecision >= 0 && out.summary.withDecision <= 2);
  assert.ok(out.summary.withResponsibility >= 0 && out.summary.withResponsibility <= 2);
  assert.ok(out.summary.withDiscussion + out.summary.withDecision + out.summary.withResponsibility >= 1);
  // rows: input keys preserved + the three ERP columns filled
  assert.equal(out.agenda.length, 2);
  const [r1, r2] = out.agenda as Record<string, unknown>[];
  assert.equal(r1.id, "1339");
  assert.equal(r1.Attachment, "--");
  assert.equal(r1["Continue in further meeting"], "");
  for (const r of [r1, r2]) {
    assert.equal(typeof r.Discussions, "string");
    assert.equal(typeof r.Decision, "string");
    assert.equal(typeof r.Responsibility, "string");
    assert.ok(String(r.Discussions).trim().length > 0);
  }
  // the minutes doc is in the response by default
  assert.match(out.minutesDoc, /Minutes of Faculty Meeting/);
});

test("handleMinutesV1 includes minutesDoc by default; includeMinutesDoc: false omits it", async () => {
  const base = { ...V1_REQ, transcript: VTT, agenda: ["Faculty Accolades"], engine: "extractive" };
  const def = await handleMinutesV1(base, {}, undefined, "r1");
  assert.match(def.minutesDoc ?? "", /Minutes of Faculty Meeting/);
  assert.match(def.minutesDoc ?? "", /26-Nov-2026/);
  const off = await handleMinutesV1({ ...base, includeMinutesDoc: false }, {}, undefined, "r2");
  assert.ok(!("minutesDoc" in off));
});

test("handleMinutesV1 normalizes a title-string agenda into rows", async () => {
  const out = await handleMinutesV1({ ...V1_REQ, transcript: VTT, agenda: ["Faculty Accolades"], engine: "extractive" }, {});
  const r = out.agenda[0] as Record<string, unknown>;
  assert.equal(r.agenda_head, "Faculty Accolades");
  assert.ok("Discussions" in r && "Decision" in r && "Responsibility" in r);
});

test("handleMinutesV1 accepts raw ERP CSV text and repairs mojibake", async () => {
  const csv =
    'id,agenda_head,Decision\r\n' +
    '1339,Certificate Distribution Ceremony at Shirdi- (PGPTM)- Batch II (24/11/2026) RA,\r\n' +
    '1348,Upcoming- Industry Round Table Conference 2026 â€“ (CG),\r\n';
  const out = await handleMinutesV1({ ...V1_REQ, transcript: VTT, agenda: csv, engine: "extractive" }, {});
  const r = out.agenda[1] as Record<string, unknown>;
  assert.equal(r.id, "1348");
  assert.equal(r.agenda_head, "Upcoming- Industry Round Table Conference 2026 – (CG)");
});

test("handleMinutesV1 requires meetingId and meetingDate (422 VALIDATION_FAILED)", async () => {
  const withId = { meetingDate: "2026-11-26", transcript: VTT, agenda: ["A"], engine: "extractive" };
  const withDate = { meetingId: "M", transcript: VTT, agenda: ["A"], engine: "extractive" };
  await assert.rejects(handleMinutesV1(withId, {}), (e: unknown) =>
    e instanceof ApiError && e.status === 422 && e.code === "VALIDATION_FAILED" &&
    JSON.stringify(e.details ?? []).includes("meetingId"));
  await assert.rejects(handleMinutesV1(withDate, {}), (e: unknown) =>
    e instanceof ApiError && e.status === 422 && e.code === "VALIDATION_FAILED" &&
    JSON.stringify(e.details ?? []).includes("meetingDate"));
});

test("handleMinutesV1 rejects bad input with 422 ApiErrors", async () => {
  const base = { ...V1_REQ, transcript: VTT, engine: "extractive" };
  await assert.rejects(
    handleMinutesV1({ ...base, transcript: "" }, {}),
    (e: unknown) => e instanceof ApiError && e.status === 422 && e.code === "VALIDATION_FAILED",
  );
  await assert.rejects(
    handleMinutesV1({ ...base, agenda: [] }, {}),
    (e: unknown) => e instanceof ApiError && e.status === 422,
  );
  await assert.rejects(
    handleMinutesV1({ ...base, agenda: [{ id: 1 }, "Faculty Accolades"] }, {}),
    (e: unknown) =>
      e instanceof ApiError && e.status === 422 && JSON.stringify(e.details).includes("agenda[0]"),
  );
  await assert.rejects(
    handleMinutesV1({ ...base, agenda: ["A"], engine: "magic" }, {}),
    (e: unknown) => e instanceof ApiError && e.status === 422,
  );
  await assert.rejects(
    handleMinutesV1({ ...base, transcript: "no cues here at all" }, {}),
    (e: unknown) => e instanceof ApiError && e.status === 422,
  );
});

test("handleMinutesV1 returns 503 LLM_UNAVAILABLE when the local LLM endpoint is down", async () => {
  // 127.0.0.1:9 (the discard port) refuses connections instantly: every row
  // errors, so the whole meeting is a 503, not a 200 full of per-row errors.
  await assert.rejects(
    handleMinutesV1(
      {
        ...V1_REQ,
        transcript: VTT,
        agenda: ["Faculty Accolades", "GDPI (APG)"],
        engine: "local",
        model: "m",
        endpoint: "http://127.0.0.1:9/v1",
      },
      {},
    ),
    (e: unknown) => e instanceof ApiError && e.status === 503 && e.code === "LLM_UNAVAILABLE",
  );
});

test("handler echoes inbound X-Request-Id in the payload and the response header", async () => {
  const body = JSON.stringify({ ...V1_REQ, transcript: VTT, agenda: ["A"], engine: "extractive" });
  const { res, result } = fakeRes();
  await handler(fakeReq("POST", "/api/v1/minutes", body, { "x-request-id": "erp-trace-1" }) as never, res as never, { engine: "extractive" });
  assert.equal(result.status, 200);
  assert.equal(result.headers["x-request-id"], "erp-trace-1");
  assert.equal(JSON.parse(result.body).requestId, "erp-trace-1");
});

test("handler error bodies carry requestId and the known meetingId", async () => {
  // missing meetingDate -> 422
  const body = JSON.stringify({ meetingId: "MTG-X", transcript: VTT, agenda: ["A"], engine: "extractive" });
  const { res, result } = fakeRes();
  await handler(fakeReq("POST", "/api/v1/minutes", body, { "x-request-id": "t2" }) as never, res as never, { engine: "extractive" });
  assert.equal(result.status, 422);
  const b = JSON.parse(result.body);
  assert.equal(b.status, "error");
  assert.equal(b.requestId, "t2");
  assert.equal(b.meetingId, "MTG-X");
});

test("normalizeAgenda accepts row objects, string arrays, JSON-array strings, and line text", () => {
  const rows = normalizeAgenda([{ agenda_head: "A" }, "B", 7]);
  assert.deepEqual(rows, [{ agenda_head: "A" }, { agenda_head: "B" }, { agenda_head: "7" }]);
  assert.deepEqual(
    normalizeAgenda('["A", "B"]'),
    [{ agenda_head: "A" }, { agenda_head: "B" }],
  );
  assert.deepEqual(normalizeAgenda("1. A\n2) B\nC"), [
    { agenda_head: "A" },
    { agenda_head: "B" },
    { agenda_head: "C" },
  ]);
  assert.deepEqual(normalizeAgenda(""), []);
});

test("pointerOfRow recognizes the pointer column case-insensitively", () => {
  assert.equal(pointerOfRow({ Agenda_Head: "  X  " }), "X");
  assert.equal(pointerOfRow({ id: 5, title: "Y" }), "Y");
  assert.equal(pointerOfRow({ id: 5 }), "");
});

// ---- API-key auth ------------------------------------------------------------

function keyReq(headers: Record<string, string> = {}) {
  const body = { ...V1_REQ, transcript: VTT, agenda: ["A"], engine: "extractive" };
  return fakeReq("POST", "/api/v1/minutes", JSON.stringify(body), headers);
}

test("checkApiKey returns ok / missing / invalid", () => {
  const config: Config = { server: { apiKeys: ["secret"] } };
  assert.equal(checkApiKey(fakeReq("POST", "/x", undefined, { "x-api-key": "secret" }) as never, config), "ok");
  assert.equal(checkApiKey(fakeReq("POST", "/x", undefined, { "x-api-key": "other" }) as never, config), "invalid");
  assert.equal(checkApiKey(fakeReq("POST", "/x") as never, config), "missing");
  // no apiKeys configured: anything sent is invalid, absent is missing
  assert.equal(checkApiKey(fakeReq("POST", "/x", undefined, { "x-api-key": "x" }) as never, {}), "invalid");
  assert.equal(checkApiKey(fakeReq("POST", "/x") as never, {}), "missing");
});

test("handler: requireApiKey=true with no key -> 401 UNAUTHORIZED envelope", async () => {
  const config: Config = { server: { apiKeys: ["secret"], requireApiKey: true } };
  const { res, result } = fakeRes();
  await handler(keyReq() as never, res as never, config);
  assert.equal(result.status, 401);
  const body = JSON.parse(result.body);
  assert.equal(body.status, "error");
  assert.equal(typeof body.requestId, "string");
  assert.ok(body.requestId.length > 0);
  assert.deepEqual(body.error, { code: "UNAUTHORIZED", message: "A valid X-API-Key is required." });
});

test("handler: wrong key -> 401 even when auth is not required", async () => {
  const config: Config = { server: { apiKeys: ["secret"], requireApiKey: false } };
  const { res, result } = fakeRes();
  await handler(keyReq({ "x-api-key": "WRONG" }) as never, res as never, config);
  assert.equal(result.status, 401);
  assert.equal(JSON.parse(result.body).error.code, "UNAUTHORIZED");
});

test("handler: requireApiKey=false with no key -> passes (200)", async () => {
  const config: Config = { server: { apiKeys: ["secret"], requireApiKey: false }, engine: "extractive" };
  const { res, result } = fakeRes();
  await handler(keyReq() as never, res as never, config);
  assert.equal(result.status, 200);
});

test("handler: right key -> passes (200)", async () => {
  const config: Config = { server: { apiKeys: ["secret"], requireApiKey: true }, engine: "extractive" };
  const { res, result } = fakeRes();
  await handler(keyReq({ "x-api-key": "secret" }) as never, res as never, config);
  assert.equal(result.status, 200);
});

test("handler: the web page stays open without a key", async () => {
  const config: Config = { server: { apiKeys: ["secret"], requireApiKey: true } };
  const { res, result } = fakeRes();
  await handler(fakeReq("GET", "/") as never, res as never, config);
  assert.equal(result.status, 200);
  assert.ok(result.body.includes("<!doctype html") || result.body.includes("<html"));
});

// ---- readiness probe, LLM health, body cap ----------------------------------

test("checkLlmHealth reports unreachable for a dead endpoint", async () => {
  const out = await checkLlmHealth("http://127.0.0.1:9", 500);
  assert.equal(out.reachable, false);
  assert.ok(out.pingMs >= 0);
});

test("GET /readyz: extractive engine is ready without any LLM", async () => {
  const { res, result } = fakeRes();
  await handler(fakeReq("GET", "/readyz") as never, res as never, { engine: "extractive" });
  assert.equal(result.status, 200);
  const b = JSON.parse(result.body);
  assert.equal(b.status, "ready");
  assert.equal(b.engine, "extractive");
});

test("GET /readyz: local engine with a dead LLM endpoint is 503 not_ready", async () => {
  const { res, result } = fakeRes();
  const config: Config = { engine: "local", local: { endpoint: "http://127.0.0.1:9/v1", model: "m" } };
  await handler(fakeReq("GET", "/readyz") as never, res as never, config);
  assert.equal(result.status, 503);
  const b = JSON.parse(result.body);
  assert.equal(b.status, "not_ready");
  assert.match(b.reason, /LLM endpoint unreachable/);
});

test("readBody rejects an over-limit body with 413 PAYLOAD_TOO_LARGE", async () => {
  const { PassThrough } = await import("node:stream");
  const stream = new PassThrough();
  const p = readBody(stream as never, 100);
  stream.write(Buffer.alloc(60, 1));
  stream.write(Buffer.alloc(60, 1)); // 120 > 100
  await assert.rejects(p, (e: unknown) =>
    e instanceof ApiError && e.status === 413 && e.code === "PAYLOAD_TOO_LARGE");
});

test("readBody measures the limit in BYTES, not decoded characters", async () => {
  // 100 x "€" is 100 characters but 300 UTF-8 bytes: a character-counting cap
  // would let 3x the bytes in. The cap must fire on bytes.
  const { PassThrough } = await import("node:stream");
  const stream = new PassThrough();
  const p = readBody(stream as never, 100);
  stream.write(Buffer.from("€".repeat(100), "utf8")); // 300 bytes
  stream.end();
  await assert.rejects(p, (e: unknown) =>
    e instanceof ApiError && e.status === 413 && e.code === "PAYLOAD_TOO_LARGE");
});

test("over-limit upload over a REAL socket: the client gets the 413 envelope and the server stays healthy", async () => {
  // The unit tests above use a PassThrough fake; this one goes through a real
  // TCP connection, because the over-limit path tears down the request and the
  // documented 413 body must still reach the client (and the server must not
  // die writing to a destroyed socket).
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const over = "x".repeat(50 * 1024 * 1024 + 64); // 50 MB + 64 bytes
    const res = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const r = request(
        {
          host: "127.0.0.1",
          port,
          path: "/api/v1/minutes",
          method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": over.length },
        },
        resolve,
      );
      r.on("error", reject);
      r.end(over);
    });
    let text = "";
    res.setEncoding("utf8");
    for await (const c of res) text += c;
    assert.equal(res.statusCode, 413);
    const body = JSON.parse(text);
    assert.equal(body.status, "error");
    assert.equal(body.error.code, "PAYLOAD_TOO_LARGE");
    // the server must still answer after an over-limit request
    const ok = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json());
    assert.deepEqual(ok, { status: "ok" });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("handler rejects an X-Request-Id with unsafe characters (falls back to a uuid)", async () => {
  // A newline in the inbound id would inject a line into the console/journal
  // log; other odd bytes can fake the audit trail. Only a safe charset is kept.
  const body = JSON.stringify({ ...V1_REQ, transcript: VTT, agenda: ["A"], engine: "extractive" });
  const { res, result } = fakeRes();
  await handler(
    fakeReq("POST", "/api/v1/minutes", body, { "x-request-id": "bad\nINJECTED LINE" }) as never,
    res as never,
    { engine: "extractive" },
  );
  assert.equal(result.status, 200);
  const rid = result.headers["x-request-id"] ?? "";
  assert.ok(!rid.includes("\n"), "injected newline must not be echoed");
  assert.match(rid, /^[A-Za-z0-9._:-]+$/);
});

// ---- observability: client ip, /api/logs, /logs page, route banner -----------

function withSocket(remoteAddress: string, headers: Record<string, string> = {}): unknown {
  const req = fakeReq("GET", "/x", undefined, headers);
  (req as { socket?: unknown }).socket = { remoteAddress };
  return req;
}

test("clientIp uses the socket peer for LAN clients and ignores a spoofed cf-connecting-ip", () => {
  assert.equal(
    clientIp(withSocket("192.168.1.50", { "cf-connecting-ip": "9.9.9.9" }) as never),
    "192.168.1.50",
    "a non-loopback peer must not be replaced by the header",
  );
});

test("clientIp trusts cf-connecting-ip only when the peer is loopback (the tunnel)", () => {
  assert.equal(clientIp(withSocket("::1", { "cf-connecting-ip": "5.6.7.8" }) as never), "5.6.7.8");
  assert.equal(clientIp(withSocket("127.0.0.1", { "cf-connecting-ip": "5.6.7.8" }) as never), "5.6.7.8");
  // a bogus header value is dropped, the peer is kept
  assert.equal(clientIp(withSocket("127.0.0.1", { "cf-connecting-ip": "not-an-ip" }) as never), "127.0.0.1");
});

test("handler writes the client ip into the JSONL audit line", async () => {
  const logDir = await mkdtemp(join(tmpdir(), "mom-obs-"));
  const body = JSON.stringify({ ...V1_REQ, transcript: VTT, agenda: ["A"], engine: "extractive" });
  const { res } = fakeRes();
  await handler(
    ((): unknown => {
      const r = fakeReq("POST", "/api/v1/minutes", body);
      (r as { socket?: unknown }).socket = { remoteAddress: "192.168.1.50" };
      return r;
    })() as never,
    res as never,
    { engine: "extractive", server: { logDir } },
  );
  const lines = (await readFile(join(logDir, "server.jsonl"), "utf8")).trim().split("\n");
  const entry = JSON.parse(lines[lines.length - 1]);
  assert.equal(entry.ip, "192.168.1.50");
});

test("readLogTail returns the last N parsed entries and skips malformed lines", async () => {
  const logDir = await mkdtemp(join(tmpdir(), "mom-obs-"));
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    join(logDir, "server.jsonl"),
    JSON.stringify({ n: 1 }) + "\nnot json\n" + JSON.stringify({ n: 2 }) + "\n" + JSON.stringify({ n: 3 }) + "\n",
    "utf8",
  );
  assert.deepEqual(readLogTail(logDir, 2), [{ n: 2 }, { n: 3 }]);
  assert.deepEqual(readLogTail(logDir, 100), [{ n: 1 }, { n: 2 }, { n: 3 }]);
  assert.deepEqual(readLogTail(join(logDir, "missing"), 10), []);
});

test("GET /api/logs returns the recent audit entries as JSON", async () => {
  const logDir = await mkdtemp(join(tmpdir(), "mom-obs-"));
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    join(logDir, "server.jsonl"),
    JSON.stringify({ ts: "t", requestId: "r1", method: "POST", path: "/api/v1/minutes", httpStatus: 200, ip: "192.168.1.50" }) + "\n",
    "utf8",
  );
  const { res, result } = fakeRes();
  await handler(fakeReq("GET", "/api/logs") as never, res as never, { server: { logDir } });
  assert.equal(result.status, 200);
  const body = JSON.parse(result.body);
  assert.equal(body.status, "ok");
  assert.equal(body.entries.length, 1);
  assert.equal(body.entries[0].ip, "192.168.1.50");
  assert.equal(body.entries[0].path, "/api/v1/minutes");
});

test("GET /api/logs requires the key when requireApiKey is on (it is an /api/* route)", async () => {
  const config = { server: { apiKeys: ["secret"], requireApiKey: true } };
  const { res, result } = fakeRes();
  await handler(fakeReq("GET", "/api/logs") as never, res as never, config);
  assert.equal(result.status, 401);
  assert.equal(JSON.parse(result.body).error.code, "UNAUTHORIZED");
  const ok = fakeRes();
  await handler(fakeReq("GET", "/api/logs", undefined, { "x-api-key": "secret" }) as never, ok.res as never, { ...config, server: { ...config.server, logDir: await mkdtemp(join(tmpdir(), "mom-obs-")) } });
  assert.equal(ok.result.status, 200);
});

test("GET /logs serves the observability page", async () => {
  const { res, result } = fakeRes();
  await handler(fakeReq("GET", "/logs") as never, res as never, {});
  assert.equal(result.status, 200);
  assert.match(result.headers["content-type"] ?? "", /text\/html/);
  assert.match(result.body, /Observability/i);
  assert.match(result.body, /\/api\/logs/);
});

test("routeBanner lists every route with the LAN base url", () => {
  const banner = routeBanner(8000, ["192.168.1.20"]);
  for (const p of ["/", "/healthz", "/readyz", "/logs", "/api/logs", "/swagger.json", "/api/docs", "/api/v1/minutes", "/api/extract"]) {
    assert.ok(banner.includes(`http://192.168.1.20:8000${p === "/" ? "" : p}`), `banner must list ${p}`);
  }
  assert.ok(banner.includes("192.168.1.20"));
});

test("the audit line counts bytesOut in BYTES, not characters", async () => {
  const logDir = await mkdtemp(join(tmpdir(), "mom-obs-"));
  const { writeFile } = await import("node:fs/promises");
  // seed one entry whose JSON carries multibyte UTF-8 (3 chars, 9 bytes)
  await writeFile(
    join(logDir, "server.jsonl"),
    JSON.stringify({ ts: "t", requestId: "seed", ip: "€€€", method: "GET", path: "/x", httpStatus: 200 }) + "\n",
    "utf8",
  );
  const { res, result } = fakeRes();
  await handler(fakeReq("GET", "/api/logs") as never, res as never, { server: { logDir } });
  assert.equal(result.status, 200);
  const lines = (await readFile(join(logDir, "server.jsonl"), "utf8")).trim().split("\n");
  const entry = JSON.parse(lines[lines.length - 1]);
  assert.equal(entry.path, "/api/logs");
  assert.ok(Buffer.byteLength(result.body, "utf8") > result.body.length, "fixture must be multibyte");
  assert.equal(entry.bytesOut, Buffer.byteLength(result.body, "utf8"));
});

test("real socket: a request lands in /api/logs with the client ip", async () => {
  const logDir = await mkdtemp(join(tmpdir(), "mom-obs-"));
  const server = createServer((req, res) => void handler(req, res, { server: { logDir } }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await fetch(`http://127.0.0.1:${port}/healthz`);
    const logs = await fetch(`http://127.0.0.1:${port}/api/logs`).then((r) => r.json());
    const line = logs.entries.find((e: { path: string }) => e.path === "/healthz");
    assert.ok(line, "the healthz request must be in the log");
    assert.equal(line.ip, "127.0.0.1");
    assert.equal(line.httpStatus, 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ---- OpenAPI spec + Scalar docs ---------------------------------------------

test("docs/openapi.json is valid OpenAPI 3 with the documented pieces", async () => {
  const { readFile } = await import("node:fs/promises");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const spec = JSON.parse(await readFile(join(root, "docs", "openapi.json"), "utf8"));
  assert.ok(String(spec.openapi).startsWith("3."), "openapi version must be 3.x");
  assert.equal(spec.info.title, "MoM Minutes API");
  assert.ok(spec.paths["/api/v1/minutes"].post, "POST /api/v1/minutes must be documented");
  assert.ok(spec.paths["/healthz"].get, "GET /healthz must be documented");
  assert.ok(spec.paths["/readyz"].get, "GET /readyz must be documented");
  assert.ok(spec.components.securitySchemes.apiKey, "apiKey security scheme required");
  assert.equal(spec.components.securitySchemes.apiKey.in, "header");
  assert.equal(spec.components.securitySchemes.apiKey.name, "X-API-Key");
  for (const s of ["MinutesRequest", "AgendaRow", "MinutesResponse", "Summary", "ErrorEnvelope"]) {
    assert.ok(spec.components.schemas[s], `schema ${s} required`);
  }
});

test("GET /swagger.json serves the spec publicly", async () => {
  const { res, result } = fakeRes();
  await handler(fakeReq("GET", "/swagger.json") as never, res as never, { server: { requireApiKey: true } });
  assert.equal(result.status, 200);
  assert.match(result.headers["content-type"] ?? "", /application\/json/);
  const spec = JSON.parse(result.body);
  assert.ok(spec.paths["/api/v1/minutes"].post);
});

test("GET /api/docs serves the Scalar page publicly", async () => {
  const { res, result } = fakeRes();
  await handler(fakeReq("GET", "/api/docs") as never, res as never, { server: { requireApiKey: true } });
  assert.equal(result.status, 200);
  assert.match(result.body, /Scalar.createApiReference/);
});

test("fillAgendaRow fills the ERP columns, adds error when present, keeps keys", () => {
  const out = fillAgendaRow(
    { id: "1", agenda_head: "A", Attachment: "--" },
    { pointer: "A", discussion: "d", decision: "Not defined", responsibility: "R", located: true, error: "boom" },
  );
  assert.equal(out.Discussions, "d");
  assert.equal(out.Decision, "Not defined");
  assert.equal(out.Responsibility, "R");
  assert.equal(out.error, "boom");
  assert.equal(out.id, "1");
  assert.equal(out.Attachment, "--");
});
