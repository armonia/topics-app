/**
 * The unit runner fails a run that outlasts its wall budget and names the slowest files.
 *
 * @covers GATE-12
 */
import { describe, expect, test } from "bun:test";
import { budgetOverrun, scaledBudget, wallBudgetOf } from "../../scripts/test-unit-shards";

describe("unit run wall budget", () => {
  test("reads --budget and ignores junk", () => {
    expect(wallBudgetOf(["--budget=600"])).toBe(600);
    expect(wallBudgetOf(["--budget=x"])).toBeNull();
    expect(wallBudgetOf([])).toBeNull();
  });

  test("passes within budget or without one", () => {
    expect(budgetOverrun(100, 600, [])).toBeNull();
    expect(budgetOverrun(9999, null, [])).toBeNull();
  });

  test("fails past budget and names the slowest files first", () => {
    const msg = budgetOverrun(700, 600, [
      { file: "a.test.ts", wallS: 1 },
      { file: "slow.test.ts", wallS: 90 },
    ]);
    expect(msg).toContain("over the budget of 600s");
    expect(msg!.indexOf("slow.test.ts")).toBeLessThan(msg!.indexOf("a.test.ts"));
  });
});

describe("scaledBudget", () => {
  test("a loaded runner stretches the wall budget by the load slack", () => {
    expect(scaledBudget(600, 4)).toBe(2400);
    expect(budgetOverrun(955, scaledBudget(600, 4), [])).toBeNull();
  });
  test("no budget stays none, and a slack below 1 never shrinks it", () => {
    expect(scaledBudget(null, 4)).toBeNull();
    expect(scaledBudget(600, 0.5)).toBe(600);
  });
});
