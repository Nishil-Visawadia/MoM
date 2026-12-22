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

function itemObj(o: Record<string, string>) {
  return { choices: [{ message: { content: JSON.stringify(o) } }] };
}

function capturingCalls(responder: (body: Record<string, unknown>, i: number) => unknown) {
  const calls: { body: Record<string, unknown> }[] = [];
  const fetchImpl = async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    calls.push({ body });
    const i = calls.length - 1;
    const r = responder(body, i);
    return fakeFetch(r)("", init);
  };
  return { calls, fetchImpl };
}

test("per-item mode makes one call per agenda item, each with only that item's span", async () => {
  const T2: Transcript = {
    cues: [
      { index: 1, start: 0, end: 10, text: "Good morning, the meeting will now begin." },
      { index: 2, start: 10, end: 20, text: "The GDPI process. Process owners need to be identified." },
      { index: 3, start: 20, end: 30, text: "Responsibility is given to Dr. Arjun Ghatule." },
      { index: 4, start: 30, end: 40, text: "Let us move to the next point." },
      { index: 5, start: 40, end: 50, text: "Tea and refreshments will be provided later." },
      { index: 6, start: 50, end: 60, text: "The PGDM advisory board meeting date was fixed. Vandana will send invites." },
      { index: 7, start: 60, end: 70, text: "Any other point?" },
    ],
    durationSec: 70,
  };
  const { calls, fetchImpl } = capturingCalls((_b, i) =>
    i === 0
      ? itemObj({ discussion: "GDPI discussed.", decision: "Owners to be identified.", responsibility: "Dr. Arjun Ghatule" })
      : itemObj({ discussion: "Board meeting scheduled.", decision: "Meeting date fixed.", responsibility: "Vandana" }),
  );
  const engine = new LocalEngine({ endpoint: "http://x/v1", model: "m", perItem: true, maxTokensItem: 384, fetchImpl });
  const res = await engine.extract(T2, ["GDPI (APG)", "PGDM Advisory Board Meeting"]);

  assert.equal(calls.length, 2);
  const user0 = (calls[0].body.messages as { content: string }[])[1].content;
  const user1 = (calls[1].body.messages as { content: string }[])[1].content;
  assert.ok(user0.includes("GDPI (APG)"));
  assert.ok(user0.includes("Process owners need to be identified."));
  assert.ok(!user0.includes("advisory board meeting date"), "item 0 must not see item 1's span");
  assert.ok(user1.includes("PGDM Advisory Board Meeting"));
  assert.ok(user1.includes("Vandana will send invites."));
  assert.ok(!user1.includes("GDPI process"), "item 1 must not see item 0's span");

  assert.equal(res.length, 2);
  assert.equal(res[0].responsibility, "Dr. Arjun Ghatule", "the explicit assignment in the bounded GDPI context should be retained");
  assert.equal(res[1].decision, "Meeting date fixed.");
  assert.equal(res[0].spanStartSec, 0, "timestamp includes the bounded context immediately before the evidence cue");
  assert.equal(res[1].located, true);
  // per-item completion budget and thinking off are both sent
  assert.equal(calls[0].body.max_tokens, 768);
  assert.equal(calls[0].body.reasoning_effort, "none");
});

test("per-item mode skips unmatched agenda items instead of sending the full transcript", async () => {
  const { calls, fetchImpl } = capturingCalls(() => itemObj({ discussion: "Not defined", decision: "Not defined", responsibility: "Not defined" }));
  const engine = new LocalEngine({ endpoint: "http://x/v1", model: "m", perItem: true, fetchImpl });
  const res = await engine.extract(T, ["Zebra committee"]);
  assert.equal(calls.length, 0, "unmatched agenda items must not trigger a full-transcript fallback");
  assert.equal(res[0].located, false);
  assert.equal(res[0].discussion, NOT_DEFINED);
  assert.match(res[0].error ?? "", /No sufficiently relevant transcript passage/);
});

test("per-item mode: a single call failing degrades only that row", async () => {
  const { calls, fetchImpl } = capturingCalls((_b, i) => (i === 0 ? {} : itemObj({ discussion: "ok", decision: "Not defined", responsibility: "Not defined" })));
  const engine = new LocalEngine({ endpoint: "http://x/v1", model: "m", perItem: true, fetchImpl });
  const res = await engine.extract(T, ["GDPI (APG)", "Process owners"]);
  assert.ok(res[0].error, "failing item carries an error");
  assert.equal(res[1].discussion, "ok", "next item still processed");
  assert.equal(calls.length, 2);
});

test("per-item mode accepts a single-element array response", async () => {
  const { fetchImpl } = capturingCalls(() => ({
    choices: [{ message: { content: JSON.stringify([{ discussion: "d", decision: "Not defined", responsibility: "Not defined" }]) } }],
  }));
  const engine = new LocalEngine({ endpoint: "http://x/v1", model: "m", perItem: true, fetchImpl });
  const res = await engine.extract(T, ["GDPI (APG)"]);
  assert.equal(res[0].discussion, "d");
});


test("per-item mode stops issuing requests after the model service fails", async () => {
  const { calls, fetchImpl } = capturingCalls(() => ({}));
  const failingFetch = async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    calls.push({ body });
    return { ok: false, status: 500, text: async () => "model process unavailable", json: async () => ({}) };
  };
  const engine = new LocalEngine({ endpoint: "http://x/v1", model: "m", perItem: true, fetchImpl: failingFetch });
  const res = await engine.extract(T, ["GDPI (APG)", "Second agenda", "Third agenda"]);
  assert.equal(calls.length, 1, "do not hammer a model service that has failed");
  assert.ok(res.every((item) => item.error));
  assert.match(res[1].error ?? "", /not attempted/);
});

test("per-item mode validates responsibility against the agenda passage", async () => {
  const { fetchImpl } = capturingCalls(() => itemObj({
    discussion: "The GDPI process was discussed.",
    decision: "Not defined",
    responsibility: "Professor Susan",
  }));
  const engine = new LocalEngine({ endpoint: "http://x/v1", model: "m", perItem: true, fetchImpl });
  const res = await engine.extract(T, ["GDPI (APG)"]);
  assert.equal(res[0].responsibility, NOT_DEFINED, "a name not present in this agenda passage is not an owner");
});


test("per-item mode combines separate relevant transcript excerpts without sending the whole meeting", async () => {
  const transcript: Transcript = {
    cues: [
      { index: 1, start: 0, end: 8, text: "The Harvard cost study was introduced for review." },
      { index: 2, start: 8, end: 16, text: "The team compared the cost assumptions and methodology." },
      { index: 3, start: 16, end: 24, text: "We will now move to the alumni engagement update." },
      { index: 4, start: 24, end: 32, text: "The alumni team shared its progress with students." },
      { index: 5, start: 32, end: 40, text: "A separate point was raised about classroom schedules." },
      { index: 6, start: 40, end: 48, text: "Returning to the Harvard study, revised costing assumptions were reviewed." },
      { index: 7, start: 48, end: 56, text: "The Harvard analysis needs one more comparison before it is finalised." },
      { index: 8, start: 56, end: 64, text: "The next item concerns the language laboratory." },
    ],
    durationSec: 64,
  };
  const { calls, fetchImpl } = capturingCalls(() => itemObj({
    discussion: "The Harvard cost study was reviewed.\\n- The assumptions and methodology were compared.\\n- Revised costing assumptions require one further comparison.",
    decision: "Not defined",
    responsibility: "Not defined",
  }));
  const engine = new LocalEngine({ endpoint: "http://x/v1", model: "m", perItem: true, fetchImpl });
  const result = await engine.extract(transcript, ["Harvard Cost Study Meeting", "Language Lab"]);
  assert.equal(calls.length, 2);
  const prompt = (calls[0].body.messages as { content: string }[])[1].content;
  assert.match(prompt, /introduced for review/i);
  assert.match(prompt, /revised costing assumptions/i);
  assert.doesNotMatch(prompt, /language laboratory/i, "unrelated topics must not be included");
  assert.equal(result[0].located, true);
  assert.equal(result[0].discussion.toLowerCase().includes("revised costing"), true);
});


test("accepts explicit taking-charge language for a named action owner", async () => {
  const transcript: Transcript = {
    cues: [
      { index: 1, start: 0, end: 8, text: "The language lab was discussed." },
      { index: 2, start: 8, end: 16, text: "Dr Shamali and Clinton are taking charge of setting it up." },
      { index: 3, start: 16, end: 24, text: "The equipment list will be prepared next week." },
    ],
    durationSec: 24,
  };
  const engine = new LocalEngine({
    endpoint: "http://x/v1",
    model: "m",
    perItem: true,
    fetchImpl: fakeFetch(itemObj({
      discussion: "The language lab setup was discussed.",
      decision: "Not defined",
      responsibility: "Shamali",
    })),
  });
  const result = await engine.extract(transcript, ["Language Lab (Shamali, Clinton)"]);
  assert.equal(result[0].responsibility, "Shamali");
});
