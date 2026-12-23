/** @covers MP-FALLBACK-01 */
import { describe, expect, test } from "bun:test";
import { applyUsageFallback, fallbackNotice, isUsageExhaustedError, pickFallbackProvider, type FallbackCandidate } from "./usage-fallback";

const all: FallbackCandidate[] = [
  { name: "claude-code", connected: true, streams: true },
  { name: "codex", connected: true, streams: true },
  { name: "muse", connected: true, streams: true },
  { name: "openai", connected: true, streams: true },
];
const none = () => false;

describe("usage exhausted errors", () => {
  test("the three walls are recognised, a plain failure is not", () => {
    expect(isUsageExhaustedError("You've hit your usage limit. Try again at Dec 7th, 2026 1:00 AM.")).toBe(true);
    expect(isUsageExhaustedError("API 429: usage window exhausted, resets at 2026-12-06T20:00:00Z")).toBe(true);
    expect(isUsageExhaustedError("Your credit balance is too low to access the API")).toBe(true);
    expect(isUsageExhaustedError("API 500 internal error")).toBe(false);
    expect(isUsageExhaustedError(undefined)).toBe(false);
  });
});

describe("the provider that takes over", () => {
  test("a spent Codex hands over to the first preferred provider", () => {
    expect(pickFallbackProvider("codex", all, none)).toBe("claude-code");
  });
  test("a provider on the spent plan is skipped", () => {
    expect(pickFallbackProvider("claude-code", all.filter((c) => c.name !== "codex"), none)).toBe("muse");
  });
  test("held, disconnected and non streaming providers are skipped; nobody left gives null", () => {
    const list: FallbackCandidate[] = [
      { name: "claude-code", connected: true, streams: true },
      { name: "muse", connected: false, streams: true },
      { name: "openai", connected: true, streams: false },
    ];
    expect(pickFallbackProvider("codex", list, (n) => n === "claude-code")).toBeNull();
  });
});

describe("a turn that dies on a spent plan", () => {
  test("moves the chat to the next provider and drops the old model", () => {
    const topic: { provider: string; model: string | null } = { provider: "codex", model: "gpt-5" };
    const next = applyUsageFallback({ error: "You've hit your usage limit.", currentProvider: "codex", topic, candidates: all, isHeld: none });
    expect(next).toBe("claude-code");
    expect(topic).toEqual({ provider: "claude-code", model: null });
    expect(fallbackNotice("codex", next!)).toContain("claude-code");
  });
  test("credit too low falls back at once; an unrelated error leaves the topic alone", () => {
    const spent = { provider: "claude-code", model: null };
    expect(applyUsageFallback({ error: "credit balance is too low", currentProvider: "claude-code", topic: spent, candidates: all, isHeld: none })).toBe("codex");
    const other = { provider: "codex", model: "m" };
    expect(applyUsageFallback({ error: "API 500", currentProvider: "codex", topic: other, candidates: all, isHeld: none })).toBeNull();
    expect(other).toEqual({ provider: "codex", model: "m" });
  });
  test("a chat with a limited list of tools stays on its engine, even with an empty list", () => {
    for (const tools of [["bash"], []]) {
      const limited = { provider: "topics", model: "m", tools };
      expect(applyUsageFallback({ error: "API 429: usage window exhausted", currentProvider: "topics", topic: limited, candidates: all, isHeld: none })).toBeNull();
      expect(limited).toEqual({ provider: "topics", model: "m", tools });
    }
    const normal = { provider: "topics", model: "m", tools: null };
    expect(applyUsageFallback({ error: "API 429: usage window exhausted", currentProvider: "topics", topic: normal, candidates: all, isHeld: none })).not.toBeNull();
  });
});
