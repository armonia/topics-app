import { describe, expect, test } from "bun:test";
import { resolveProjectLimit } from "./project-limit";

describe("pct is a fixed base (one account's week)", () => {
  test("1 percent is 1 point whatever the day quota, even unknown or tiny", () => {
    const base = { defaults: { value: 10, unit: "pct" as const } };
    expect(resolveProjectLimit("p", 40, { unit: "pct", ctx: { ...base, dayQuotaPoints: null } })).toBe(40);
    expect(resolveProjectLimit("p", 40, { unit: "pct", ctx: { ...base, dayQuotaPoints: 5.4 } })).toBe(40);
  });
});
