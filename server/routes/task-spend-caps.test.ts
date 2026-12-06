/**
 * @covers KANBAN-07
 */
import { describe, expect, test } from "bun:test";
import { applySpendCapPatch, hasSpendCapPatch, spendCapFields, spendLimitPatchError } from "./task-spend-caps";

function fakeSvc() {
  const state = { perTaskCents: 0, perDayCents: 500 };
  return {
    state,
    getSpendCaps: () => state,
    setSpendCaps: (p: { perTaskCents?: number; perDayCents?: number }) => {
      if (p.perTaskCents !== undefined) state.perTaskCents = p.perTaskCents;
      if (p.perDayCents !== undefined) state.perDayCents = p.perDayCents;
      return state;
    },
  } as never;
}

describe("machine 24h spend limit as value + unit", () => {
  test("reads the legacy cents as a currency limit, same number", () => {
    const f = spendCapFields(fakeSvc());
    expect(f.agentCostLimit24h).toEqual({ value: 500, unit: "currency" });
    expect(f.agentCostCapCents24h).toBe(500);
  });
  test("a limit body writes the day cap and counts as a spend patch", () => {
    const svc = fakeSvc();
    const body = { agentCostLimit24h: { value: 1200, unit: "currency" } };
    expect(hasSpendCapPatch(body)).toBe(true);
    applySpendCapPatch(svc, body);
    expect(spendCapFields(svc).agentCostCapCents24h).toBe(1200);
  });
  test("only currency is accepted", () => {
    expect(spendLimitPatchError({ agentCostLimit24h: { value: 5, unit: "pct" } })).not.toBeNull();
    expect(spendLimitPatchError({ agentCostLimit24h: { value: 5, unit: "currency" } })).toBeNull();
    expect(spendLimitPatchError({})).toBeNull();
  });
});
