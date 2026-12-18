/**
 * The free channels' token count, ported from the standalone router's
 * `free-router-usage-test`: `usage` read from a JSON answer or an SSE stream,
 * summed per channel and per day in the DB, reported with cap and remainder.
 *
 * @covers FREE-02
 */
import { describe, expect, test } from "bun:test";
import { extractUsage, freeUsageReport, neuronsEstimate } from "./usage";
import { FREE_CHANNELS } from "./channels";
import { scratchUsageStore } from "./fixtures-test-support";

describe("extractUsage", () => {
  test("from a whole JSON answer", () => {
    const body = '{"choices":[{"message":{"content":"ok"}}],"usage":{"prompt_tokens":120,"completion_tokens":30,"total_tokens":150}}';
    expect(extractUsage(body)).toEqual({ prompt_tokens: 120, completion_tokens: 30 });
  });

  test("from the last event of an SSE stream: the last one wins, not the first", () => {
    const sse = 'data: {"choices":[{"delta":{"content":"o"}}],"usage":null}\n\n'
      + 'data: {"choices":[{"delta":{"content":"k"}}]}\n\n'
      + 'data: {"choices":[],"usage":{"prompt_tokens":900,"completion_tokens":40,"total_tokens":940}}\n\n'
      + "data: [DONE]\n\n";
    expect(extractUsage(new TextEncoder().encode(sse))).toEqual({ prompt_tokens: 900, completion_tokens: 40 });
  });

  test("no usage: null, the caller estimates", () => {
    expect(extractUsage('data: {"choices":[]}\n\ndata: [DONE]\n\n')).toBeNull();
  });
});

describe("usage per channel and per day", () => {
  test("sums, caps and remainders, as the picker reads them", () => {
    const { store } = scratchUsageStore();
    store.record("groq-qwen3.8-27b", { prompt_tokens: 100, completion_tokens: 20 }, 0, "2026-12-07");
    store.record("groq-qwen3.8-27b", { prompt_tokens: 50, completion_tokens: 30 }, 0, "2026-12-07");
    store.record("groq-qwen3.8-27b", { prompt_tokens: 7, completion_tokens: 3 }, 0, "2026-12-06");
    store.record("gemini-3.8-flash", null, 400, "2026-12-07");
    const report = freeUsageReport(store, "2026-12-07");
    const groq = report.channels.find((c) => c.id === "groq-qwen3.8-27b")!;
    expect(groq.requests).toBe(2);
    expect(groq.tokens).toBe(200);
    expect([groq.cap?.unit, groq.cap?.limit]).toEqual(["tokens", 200_000]);
    expect(groq.remaining).toBe(199_800);
    const gemini = report.channels.find((c) => c.id === "gemini-3.8-flash")!;
    expect([gemini.tokens, gemini.estimated]).toEqual([400, 400]);
    expect([gemini.cap?.unit, gemini.remaining]).toEqual(["requests", 19]);
    expect(report.day).toBe("2026-12-07");
    expect(report.total_tokens).toBe(600);
    const kilo = report.channels.find((c) => c.id === "kilo-nemotron-ultra")!;
    expect([kilo.requests, kilo.tokens]).toEqual([0, 0]);
  });

  test("keeps the last 14 days and drops the older ones", () => {
    const { store, db } = scratchUsageStore();
    for (let d = 1; d <= 16; d++) store.record("mercury-2.5", null, 10, `2026-12-${String(d).padStart(2, "0")}`);
    const days = (db.query("SELECT day FROM free_router_usage ORDER BY day").all() as Array<{ day: string }>).map((r) => r.day);
    expect(days.length).toBe(14);
    expect(days[0]).toBe("2026-12-03");
  });

  test("the Cloudflare channel stops before its daily neuron threshold", () => {
    const { store } = scratchUsageStore();
    const cf = FREE_CHANNELS.find((c) => c.dailyNeurons)!;
    const body = { messages: [{ role: "user", content: "x".repeat(400) }], max_tokens: 4000 };
    const perRequest = neuronsEstimate(body);
    const fits = Math.floor(cf.dailyNeurons! / perRequest);
    for (let i = 0; i < fits; i++) expect(store.budgetTake(cf, body, "2026-12-07")).toBe(true);
    expect(store.budgetTake(cf, body, "2026-12-07")).toBe(false);
    expect(store.budgetTake(cf, body, "2026-12-08")).toBe(true);
  });
});
