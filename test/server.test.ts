import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  handleExtract,
  parseAgenda,
  handleMinutesV1,
  normalizeAgenda,
  pointerOfRow,
  fillAgendaRow,
  checkApiKey,
  handler,
  ApiError,
} from "../server.ts";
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

test("handleMinutesV1 fills the ERP rows and preserves every input key", async () => {
  const rows = [erpRow("1339", "Faculty Accolades"), erpRow("1343", "GDPI (APG)")];
  const out = await handleMinutesV1(
    { meetingDate: "2026-11-26", transcript: VTT, agenda: rows, engine: "extractive" },
    {},
  );
  assert.equal(out.status, "ok");
  assert.equal(out.meetingDate, "2026-11-26");
  assert.equal(out.engine, "extractive");
  assert.equal(out.agenda.length, 2);
  const [r1, r2] = out.agenda as Record<string, unknown>[];
  // input keys preserved
  assert.equal(r1.id, "1339");
  assert.equal(r1.Attachment, "--");
  assert.equal(r1["Continue in further meeting"], "");
  // the three ERP columns are filled (extractive always produces non-empty strings)
  for (const r of [r1, r2]) {
    assert.equal(typeof r.Discussions, "string");
    assert.equal(typeof r.Decision, "string");
    assert.equal(typeof r.Responsibility, "string");
    assert.ok(String(r.Discussions).trim().length > 0);
  }
  // the minutes doc carries the date and the pointers
  assert.match(out.minutesDoc, /Minutes of Faculty Meeting/);
  assert.match(out.minutesDoc, /26-Nov-2026/);
  assert.match(out.minutesDoc, /GDPI \(APG\)/);
});

test("handleMinutesV1 normalizes a title-string agenda into rows", async () => {
  const out = await handleMinutesV1({ transcript: VTT, agenda: ["Faculty Accolades"], engine: "extractive" }, {});
  const r = out.agenda[0] as Record<string, unknown>;
  assert.equal(r.agenda_head, "Faculty Accolades");
  assert.ok("Discussions" in r && "Decision" in r && "Responsibility" in r);
});

test("handleMinutesV1 accepts raw ERP CSV text and repairs mojibake", async () => {
  const csv =
    'id,agenda_head,Decision\r\n' +
    '1339,Certificate Distribution Ceremony at Shirdi- (PGPTM)- Batch II (24/11/2026) RA,\r\n' +
    '1348,Upcoming- Industry Round Table Conference 2026 â€“ (CG),\r\n';
  const out = await handleMinutesV1({ transcript: VTT, agenda: csv, engine: "extractive" }, {});
  const r = out.agenda[1] as Record<string, unknown>;
  assert.equal(r.id, "1348");
  assert.equal(r.agenda_head, "Upcoming- Industry Round Table Conference 2026 – (CG)");
});

test("handleMinutesV1 rejects bad input with 422 ApiErrors", async () => {
  const base = { engine: "extractive" };
  await assert.rejects(
    handleMinutesV1({ transcript: "", agenda: ["A"] }, base),
    (e: unknown) => e instanceof ApiError && e.status === 422 && e.code === "VALIDATION_FAILED",
  );
  await assert.rejects(
    handleMinutesV1({ transcript: VTT, agenda: [] }, base),
    (e: unknown) => e instanceof ApiError && e.status === 422,
  );
  await assert.rejects(
    handleMinutesV1({ transcript: VTT, agenda: [{ id: 1 }, "Faculty Accolades"] }, base),
    (e: unknown) =>
      e instanceof ApiError && e.status === 422 && JSON.stringify(e.details).includes("agenda[0]"),
  );
  await assert.rejects(
    handleMinutesV1({ transcript: VTT, agenda: ["A"], engine: "magic" }, base),
    (e: unknown) => e instanceof ApiError && e.status === 422,
  );
  await assert.rejects(
    handleMinutesV1({ transcript: "no cues here at all", agenda: ["A"] }, base),
    (e: unknown) => e instanceof ApiError && e.status === 422,
  );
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
  return fakeReq("POST", "/api/v1/minutes", JSON.stringify({ transcript: VTT, agenda: ["A"], engine: "extractive" }), headers);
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
