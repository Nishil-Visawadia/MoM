import { test } from "node:test";
import assert from "node:assert/strict";
import { LocalEngine } from "../src/engines/local.ts";
import { NOT_DEFINED } from "../src/postprocess.ts";
import type { Transcript } from "../src/types.ts";

const T: Transcript = {
  cues: [
    { index: 1, start: 0, end: 10, text: "The GDPI process. Process owners need to be identified." },
    { index: 2, start: 10, end: 20, text: "Responsibility is given to Dr. Arjun Ghatule." },
  ],
  durationSec: 20,
};

function fakeFetch(body: unknown, status = 200) {
  return async (_url: string, _init?: unknown) => ({
    ok: status < 400,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  });
}

test("local engine parses a JSON array response into D/D/R per agenda item", async () => {
  const engine = new LocalEngine({
    endpoint: "http://x/v1",
    model: "m",
    fetchImpl: fakeFetch({
      choices: [
        {
          message: {
            content: JSON.stringify([
              { pointer: "GDPI (APG)", discussion: "Discussed the process.", decision: "Owners to be identified.", responsibility: "Dr. Arjun Ghatule" },
              { pointer: "Other", discussion: "Not defined", decision: "Not defined", responsibility: "Not defined" },
            ]),
          },
        },
      ],
    }),
  });
  const res = await engine.extract(T, ["GDPI (APG)", "Other"]);
  assert.equal(res.length, 2);
  assert.equal(res[0].responsibility, "Dr. Arjun Ghatule");
  assert.equal(res[1].responsibility, NOT_DEFINED);
  assert.equal(res[0].located, true);
});

/** A fake SSE stream: the content JSON is delivered in chunks that split an SSE line mid-way. */
function fakeStreamFetch(content: string) {
  const sse = (s: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: s } }] })}\n`;
  const wire = sse(content.slice(0, 5)) + sse(content.slice(5)) + "data: [DONE]\n";
  // chunk boundaries fall in the middle of SSE lines, not at them
  const chunks = [wire.slice(0, 12), wire.slice(12, 40), wire.slice(40)];
  return async (_url: string, _init?: unknown) => {
    const enc = new TextEncoder();
    let i = 0;
    return {
      ok: true,
      status: 200,
      text: async () => wire,
      json: async () => {
        throw new Error("stream response has no JSON body");
      },
      body: {
        getReader: () => ({
          read: async () =>
            i < chunks.length
              ? { done: false, value: enc.encode(chunks[i++]) }
              : { done: true, value: undefined },
        }),
      },
    };
  };
}

test("local engine accumulates content from an SSE stream (stream: true)", async () => {
  const content = JSON.stringify([
    { pointer: "GDPI (APG)", discussion: "Discussed the process.", decision: "Owners to be identified.", responsibility: "Dr. Arjun Ghatule" },
    { pointer: "Other", discussion: "Not defined", decision: "Not defined", responsibility: "Not defined" },
  ]);
  const engine = new LocalEngine({ endpoint: "http://x/v1", model: "m", fetchImpl: fakeStreamFetch(content) });
  const res = await engine.extract(T, ["GDPI (APG)", "Other"]);
  assert.equal(res.length, 2);
  assert.equal(res[0].responsibility, "Dr. Arjun Ghatule");
  assert.equal(res[0].decision, "Owners to be identified.");
  assert.equal(res[1].responsibility, NOT_DEFINED);
});

test("local engine returns Not defined (with error) on a non-JSON response", async () => {
  const engine = new LocalEngine({
    endpoint: "http://x/v1",
    model: "m",
    fetchImpl: fakeFetch({ choices: [{ message: { content: "I cannot return JSON right now." } }] }),
  });
  const res = await engine.extract(T, ["GDPI (APG)"]);
  assert.equal(res[0].discussion, NOT_DEFINED);
  assert.ok(res[0].error);
});

test("local engine cancels the in-flight request when the caller's signal aborts", async () => {
  const ac = new AbortController();
  const engine = new LocalEngine({
    endpoint: "http://x/v1",
    model: "m",
    fetchImpl: async (_url, init) =>
      new Promise((_resolve, reject) => {
        (init as { signal?: AbortSignal }).signal?.addEventListener("abort", () =>
          reject(new Error("This operation was aborted")),
        );
      }),
  });
  const pending = engine.extract(T, ["GDPI (APG)"], ac.signal);
  setTimeout(() => ac.abort(), 50);
  const res = await pending;
  assert.ok(res[0].error?.includes("aborted"));
});

test("local engine sends Authorization: Bearer only when an apiKey is configured", async () => {
  const content = JSON.stringify([{ pointer: "A", discussion: "d", decision: "Not defined", responsibility: "Not defined" }]);
  const captured: { headers?: unknown }[] = [];
  const capturingFetch =
    (body: unknown) =>
    async (_url: string, init?: { headers?: unknown }) => {
      captured.push({ headers: init?.headers });
      return fakeFetch(body)("", init);
    };

  const withKey = new LocalEngine({
    endpoint: "http://x/v1",
    model: "m",
    apiKey: "k",
    fetchImpl: capturingFetch({ choices: [{ message: { content } }] }),
  });
  await withKey.extract(T, ["A"]);
  assert.equal((captured[0].headers as Record<string, string>)["Authorization"], "Bearer k");

  captured.length = 0;
  const noKey = new LocalEngine({
    endpoint: "http://x/v1",
    model: "m",
    fetchImpl: capturingFetch({ choices: [{ message: { content } }] }),
  });
  await noKey.extract(T, ["A"]);
  assert.ok(!("Authorization" in (captured[0].headers as Record<string, string>)), "no Authorization header without apiKey");
});

test("local engine returns Not defined (with error) on an HTTP error", async () => {
  const engine = new LocalEngine({
    endpoint: "http://x/v1",
    model: "m",
    fetchImpl: fakeFetch({}, 500),
  });
  const res = await engine.extract(T, ["GDPI (APG)"]);
  assert.equal(res[0].responsibility, NOT_DEFINED);
  assert.ok(res[0].error);
});
