/**
 * A chat turn streamed over SSE: every piece reaches the caller when the model
 * sends it, not when the turn ends. The model is an OpenAI-compatible endpoint
 * served by this file, added through the API like any other.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTarget, type Target } from "./target";

/** The model sends the next piece only when the test has seen the previous one: no clock involved. */
const PIECES = ["contract-first ", "contract-second ", "contract-third"];
const gates = PIECES.map(() => Promise.withResolvers<void>());
const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

let model: ReturnType<typeof Bun.serve>;
let target: Target;

beforeAll(async () => {
  model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    fetch(req) {
      if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "contract-model" }] });
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        async start(out) {
          for (const [i, piece] of PIECES.entries()) {
            out.enqueue(encoder.encode(chunk({ content: piece })));
            await gates[i]!.promise;
          }
          out.enqueue(encoder.encode(`${chunk({}, "stop")}data: [DONE]\n\n`));
          out.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  target = await startTarget();
}, 120_000);

afterAll(async () => {
  for (const gate of gates) gate.resolve();
  await target?.stop();
  model?.stop(true);
}, 60_000);

async function post(path: string, body: unknown, method = "POST"): Promise<any> {
  const res = await fetch(target.base + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(res.ok, `${method} ${path}: ${res.status}`).toBe(true);
  return res.json();
}

test("/api/chat delivers each piece before the model sends the next", async () => {
  await post("/api/providers/endpoints", { label: "Contract", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  const { id, sessionKey } = await post("/api/topics", { name: "Stream contract" });
  await post(`/api/topics/${id}`, { provider: "direct-contract" }, "PATCH");

  const res = await fetch(`${target.base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", "accept-encoding": "gzip, br" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: "Stream." }] }),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
  expect(res.headers.get("x-accel-buffering")).toBe("no");
  expect(res.headers.get("content-encoding")).toBeNull();

  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  const until = async (text: string) => {
    const late = Bun.sleep(10_000).then(() => "late" as const);
    while (!seen.includes(text)) {
      const next = await Promise.race([reader.read(), late]);
      if (next === "late" || next.done) throw new Error(`"${text.trim()}" did not arrive while the turn was open; got: ${seen.slice(-600)}`);
      seen += decoder.decode(next.value, { stream: true });
    }
  };

  for (const [i, piece] of PIECES.entries()) {
    await until(piece.trim());
    for (const later of PIECES.slice(i + 1)) expect(seen).not.toContain(later.trim());
    gates[i]!.resolve();
  }
  await until("[DONE]");
}, 60_000);
