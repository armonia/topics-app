/**
 * @covers KANBAN-63
 */
import { describe, expect, test } from "bun:test";
import { CONTEXT_CRITICAL_PERCENT } from "./context-thresholds";
import { contextMeasure, estimateBasis, foldChildren, ownOfCounter, sessionWeight } from "./task-countdown";

const MIN = 60_000;

describe("estimateFromHistory", () => {
  test("only the most recent cards count", () => {
    const old = Array.from({ length: 60 }, () => ({ agentMs: 500 * MIN }));
    const recent = Array.from({ length: 50 }, () => ({ agentMs: 10 * MIN }));
    expect(estimateBasis([...recent, ...old])?.departureMs).toBe(10 * MIN);
  });
});

describe("sessionWeight", () => {
  test("percent, compaction headroom and children", () => {
    const w = sessionWeight({
      usedTokens: 100_000, windowTokens: 200_000, billableTokens: 185, cacheReadTokens: 1500, costCents: 40,
      subAgents: { count: 2, billableTokens: 15, costCents: 10 },
    });
    expect(w.percent).toBe(50);
    expect(w.untilCompactionTokens).toBe(80_000);
    expect(w.totalBillableTokens).toBe(200);
    expect(w.totalCostCents).toBe(50);
  });
  test("no measured context, no percent", () => {
    const w = sessionWeight({ usedTokens: null, windowTokens: null, billableTokens: 1, cacheReadTokens: 0, costCents: 0 });
    expect(w.percent).toBeNull();
    expect(w.untilCompactionTokens).toBeNull();
  });
});

describe("contextMeasure", () => {
  test("a provider payload becomes a measure", () => {
    expect(contextMeasure({ usage: { used: 150_000, size: 1_000_000 }, estimated: true })).toEqual({ usedTokens: 150_000, windowTokens: 1_000_000, estimated: true });
  });
  test("nothing measured, no measure", () => {
    expect(contextMeasure(null)).toBeNull();
    expect(contextMeasure({ usage: { used: 0, size: 1_000_000 } })).toBeNull();
    expect(contextMeasure({ usage: { used: 10, size: 0 } })).toBeNull();
    expect(contextMeasure({ usage: {} })).toBeNull();
  });
});

describe("sessionWeight context", () => {
  const base = { billableTokens: 0, cacheReadTokens: 0, costCents: 0 };
  test("compaction point is the shared critical threshold, not a local number", () => {
    const w = sessionWeight({ ...base, usedTokens: 500_000, windowTokens: 1_000_000 });
    expect(w.untilCompactionTokens).toBe(1_000_000 * (CONTEXT_CRITICAL_PERCENT / 100) - 500_000);
    expect(w.percent).toBe(50);
    expect(w.level).toBe("critical"); // 500k used is past the absolute per-call threshold
  });
  test("level follows the shared thresholds", () => {
    expect(sessionWeight({ ...base, usedTokens: 100_000, windowTokens: 1_000_000 }).level).toBe("ok");
    expect(sessionWeight({ ...base, usedTokens: 700_000, windowTokens: 1_000_000 }).level).toBe("critical");
    expect(sessionWeight({ ...base, usedTokens: 150_000, windowTokens: 200_000 }).level).toBe("warn");
  });
  test("no measure, no percent, no level, no room figure", () => {
    const w = sessionWeight({ ...base, usedTokens: null, windowTokens: null });
    expect([w.percent, w.level, w.untilCompactionTokens]).toEqual([null, null, null]);
  });
});

describe("foldChildren and ownOfCounter", () => {
  test("sums the children", () => {
    expect(foldChildren([{ billableTokens: 100, costCents: 5 }, { billableTokens: 50, costCents: 0 }])).toEqual({ count: 2, billableTokens: 150, costCents: 5 });
    expect(foldChildren([])).toEqual({ count: 0, billableTokens: 0, costCents: 0 });
  });
  test("the counter already carries the children: own is what is left", () => {
    expect(ownOfCounter(1000, 300)).toBe(700);
    expect(ownOfCounter(100, 300)).toBe(0);
  });
});
