import { describe, expect, test } from "bun:test";
import { resolveProjectLimit } from "./project-limit";

describe("pct is a fixed base (one account's week)", () => {
  test("1 percent is 1 point with no quota to read", () => {
    const base = { defaults: { value: 10, unit: "pct" as const } };
    expect(resolveProjectLimit("p", 40, { unit: "pct", ctx: { ...base } })).toBe(40);
    expect(resolveProjectLimit("p", 40, { unit: "pct", ctx: { ...base } })).toBe(40);
  });
});
