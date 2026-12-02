// Throwaway smoke test: start the real server on a random port and hit both routes using the
// no-model extractive engine (no LLM needed). Run:  node scratch/smoke.ts
import { createServer } from "node:http";
import { handler } from "../server.ts";

const srv = createServer(handler);
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
const port = (srv.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}`;

const home = await fetch(`${base}/`);
const homeText = await home.text();
console.log("GET /            ->", home.status, "| serves page:", homeText.includes("MoM Minutes Generator"));

const res = await fetch(`${base}/api/extract`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    vtt: "WEBVTT\n\n1\n00:00:00.000 --> 00:00:05.000\nThe GDPI process. Responsibility is given to Dr. Arjun Ghatule.",
    agenda: '["GDPI (APG)"]',
    engine: "extractive",
  }),
});
const out = (await res.json()) as { result?: { agenda?: unknown[] }; minutesDoc?: string; error?: string };
console.log(
  "POST /api/extract ->", res.status,
  "| items:", out.result?.agenda?.length ?? 0,
  "| resp:", (out.result?.agenda?.[0] as { responsibility?: string })?.responsibility ?? "",
  "| doc ok:", typeof out.minutesDoc === "string" && out.minutesDoc.includes("Minutes of Faculty Meeting"),
);

const bad = await fetch(`${base}/api/extract`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ vtt: "", agenda: "[]" }),
});
console.log("POST (empty)     ->", bad.status, "(expected 400)");

srv.close();
