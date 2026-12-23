/**
 * The failover of the in-server free router, against upstreams faked at the
 * fetch boundary: which channel answers, which one goes on the bench, and on
 * which channel the tokens are counted.
 *
 * @covers FREE-02
 */
import { describe, expect, test } from "bun:test";
import { createFreeRouter, BENCH_MS } from "./router";
import { FREE_CHANNELS, type FreeCredentialName } from "./channels";
import { freeUsageReport } from "./usage";
import { completion, scratchUsageStore } from "./fixtures-test-support";

type Upstream = (body: Record<string, unknown>) => Response | Promise<Response>;

/** A router whose upstreams are keyed by model name; a model with no entry answers 500. */
function harness(upstreams: Record<string, Upstream>, credentials: Partial<Record<FreeCredentialName, string>> = {}) {
  const { store } = scratchUsageStore();
  const calls: Array<{ url: string; model: string; auth: string | null }> = [];
  let clock = Date.parse("2026-12-07T10:00:00Z");
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const headers = new Headers(init?.headers);
    calls.push({ url: String(input), model: String(body.model), auth: headers.get("Authorization") });
    const upstream = upstreams[String(body.model)];
    return upstream ? upstream(body) : new Response("boom", { status: 500 });
  }) as unknown as typeof fetch;
  const keys: Partial<Record<FreeCredentialName, string>> = {
    gemini: "k-gemini", groq: "k-groq", nim: "k-nim", cloudflare: "k-cf", "cloudflare-account": "acct",
    zai: "k-zai", inception: "k-inception", amd: "k-amd", ...credentials,
  };
  const router = createFreeRouter({
    usage: store,
    credential: (name) => keys[name],
    fetch: fakeFetch,
    now: () => clock,
  });
  const report = () => freeUsageReport(store, new Date(clock).toISOString().slice(0, 10), router.benched);
  return { router, calls, store, report, advance: (ms: number) => { clock += ms; } };
}

const ask = { model: "free-auto", messages: [{ role: "user", content: "hi" }] };
const ok = (prompt: number, completionTokens: number) => () =>
  new Response(completion("ok", { prompt, completion: completionTokens }), { status: 200, headers: { "Content-Type": "application/json" } });
const status = (code: number) => () => new Response(`{"error":{"message":"HTTP ${code}"}}`, { status: code });

describe("failover before the first byte", () => {
  test("a channel in 429 passes the request to the next one, and the tokens land on the one that answered", async () => {
    const h = harness({ "gemini-3.8-flash": status(429), "DeepSeek-V4.1-Flash": ok(120, 30) });
    const res = await h.router.chat(ask);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Free-Router-Channel")).toBe("amd-deepseek-v4.1-flash");
    expect((await res.json() as { choices: unknown[] }).choices.length).toBe(1);
    expect(h.calls.map((c) => c.model)).toEqual(["gemini-3.8-flash", "DeepSeek-V4.1-Flash"]);
    expect(h.calls[0]!.auth).toBe("Bearer k-gemini");

    const rows = h.report().channels;
    const answered = rows.find((c) => c.id === "amd-deepseek-v4.1-flash")!;
    const gemini = rows.find((c) => c.id === "gemini-3.8-flash")!;
    expect([answered.requests, answered.tokens, answered.estimated]).toEqual([1, 150, 0]);
    expect([gemini.requests, gemini.tokens]).toEqual([0, 0]);
    expect(gemini.benched).toBe("429");
  });

  test("a benched channel is skipped until its cooldown ends", async () => {
    const h = harness({ "gemini-3.8-flash": status(429), "DeepSeek-V4.1-Flash": ok(1, 1) });
    await h.router.chat(ask);
    h.calls.length = 0;
    await h.router.chat(ask);
    expect(h.calls.map((c) => c.model)).toEqual(["DeepSeek-V4.1-Flash"]);
    h.advance(BENCH_MS["429"] + 1);
    h.calls.length = 0;
    await h.router.chat(ask);
    expect(h.calls.map((c) => c.model)).toEqual(["gemini-3.8-flash", "DeepSeek-V4.1-Flash"]);
  });

  test("5xx, 401/403/404/410 and network errors move on; 413 moves on without a bench", async () => {
    const h = harness({
      "gemini-3.8-flash": status(503),
      "DeepSeek-V4.1-Flash": status(410),
      "GLM-5.3-Flash": status(413),
      "qwen/qwen3.8-27b": () => { throw new TypeError("connection refused"); },
      "nvidia/nemotron-3-ultra-550b-a55b": ok(5, 5),
    });
    const res = await h.router.chat(ask);
    expect(res.headers.get("X-Free-Router-Channel")).toBe("nim-nemotron-ultra");
    expect(h.router.benched("gemini-3.8-flash")).toBe("5xx");
    expect(h.router.benched("amd-deepseek-v4.1-flash")).toBe("dead");
    expect(h.router.benched("amd-glm-5.3-flash")).toBeNull();
    expect(h.router.benched("groq-qwen3.8-27b")).toBe("net");
  });

  test("a 400 saying the function is DEGRADED benches the channel and moves on", async () => {
    const h = harness({
      "gemini-3.8-flash": () => new Response('{"detail":"Function id x: DEGRADED function cannot be invoked"}', { status: 400 }),
      "DeepSeek-V4.1-Flash": ok(5, 5),
    });
    const res = await h.router.chat(ask);
    expect(res.status).toBe(200);
    expect(h.router.benched("gemini-3.8-flash")).toBe("5xx");
  });

  test("a genuine 4xx goes back to the client and burns no other channel", async () => {
    const h = harness({ "gemini-3.8-flash": status(400) });
    const res = await h.router.chat(ask);
    expect(res.status).toBe(400);
    expect(h.calls.length).toBe(1);
    expect(h.router.benched("gemini-3.8-flash")).toBeNull();
  });

  test("a 200 carrying an error in its body is a failure, like a 5xx", async () => {
    const h = harness({
      "gemini-3.8-flash": () => new Response('data: {"error":{"message":"upstream overloaded"}}\n\n', { status: 200 }),
      "DeepSeek-V4.1-Flash": ok(2, 2),
    });
    const res = await h.router.chat({ ...ask, stream: true });
    expect(res.headers.get("X-Free-Router-Channel")).toBe("amd-deepseek-v4.1-flash");
    expect(h.router.benched("gemini-3.8-flash")).toBe("5xx");
  });

  test("a channel without its credential is skipped without a call", async () => {
    const h = harness({ "DeepSeek-V4.1-Flash": ok(1, 1) }, { gemini: undefined });
    const res = await h.router.chat(ask);
    expect(res.headers.get("X-Free-Router-Channel")).toBe("amd-deepseek-v4.1-flash");
    expect(h.calls.map((c) => c.model)).toEqual(["DeepSeek-V4.1-Flash"]);
  });

  test("every channel down: 503 with what each one said", async () => {
    const h = harness({});
    const res = await h.router.chat(ask);
    expect(res.status).toBe(503);
    const message = (await res.json() as { error: { message: string } }).error.message;
    for (const channel of FREE_CHANNELS) expect(message).toContain(channel.id);
  });

  test("a channel asked by id is tried even while benched", async () => {
    const h = harness({ "gemini-3.8-flash": status(429), "DeepSeek-V4.1-Flash": ok(1, 1) });
    await h.router.chat(ask);
    h.calls.length = 0;
    await h.router.chat({ ...ask, model: "gemini-3.8-flash" });
    expect(h.calls.map((c) => c.model)).toEqual(["gemini-3.8-flash"]);
  });
});

describe("after the first byte", () => {
  test("a stream is forwarded whole and its final usage event counted on its channel", async () => {
    const events = [
      'data: {"choices":[{"delta":{"content":"o"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"k"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":900,"completion_tokens":40}}\n\n',
      "data: [DONE]\n\n",
    ];
    const h = harness({
      "gemini-3.8-flash": () => new Response(new ReadableStream({
        start(controller) {
          for (const event of events) controller.enqueue(new TextEncoder().encode(event));
          controller.close();
        },
      }), { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    });
    const res = await h.router.chat({ ...ask, stream: true });
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    expect(await res.text()).toBe(events.join(""));
    const gemini = h.report().channels.find((c) => c.id === "gemini-3.8-flash")!;
    expect([gemini.requests, gemini.tokens]).toEqual([1, 940]);
  });

  test("a stream that breaks after its first byte is not retried on another channel", async () => {
    const h = harness({
      "gemini-3.8-flash": () => new Response(new ReadableStream({
        pull(controller) {
          if ((controller.desiredSize ?? 0) >= 0 && !this.sent) {
            this.sent = true;
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"o"}}]}\n\n'));
            return;
          }
          controller.error(new Error("connection reset"));
        },
        sent: false,
      } as UnderlyingDefaultSource<Uint8Array> & { sent: boolean }), { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      "DeepSeek-V4.1-Flash": ok(1, 1),
    });
    const res = await h.router.chat({ ...ask, stream: true });
    expect(res.headers.get("X-Free-Router-Channel")).toBe("gemini-3.8-flash");
    await expect(res.text()).rejects.toThrow("connection reset");
    expect(h.calls.map((c) => c.model)).toEqual(["gemini-3.8-flash"]);
    expect(h.report().channels.find((c) => c.id === "gemini-3.8-flash")!.requests).toBe(1);
  });

  test("Gemini never receives the fields its API rejects", async () => {
    let seen: Record<string, unknown> = {};
    const h = harness({ "gemini-3.8-flash": (body) => { seen = body; return ok(1, 1)(); } });
    await h.router.chat({ ...ask, parallel_tool_calls: true, store: false, metadata: {}, prompt_cache_key: "k" });
    expect(Object.keys(seen).sort()).toEqual(["messages", "model"]);
  });
});
