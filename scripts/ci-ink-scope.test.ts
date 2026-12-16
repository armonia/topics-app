/**
 * Which pull requests get the click-to-ink budget.
 *
 * @covers GATE-22
 */
import { describe, expect, it } from "bun:test";
import { touchesInk } from "./ci-ink-scope.ts";

describe("ci-ink-scope", () => {
  it("client source, probe, spec and gate move the numbers", () => {
    for (const f of ["client/src/App.tsx", "tests/e2e/ink-latency.spec.ts", "tests/e2e/ink-budget.json", "scripts/check-ink-latency.ts"]) expect(touchesInk([f]), f).toBe(true);
  });
  it("server, docs and other specs do not", () => {
    expect(touchesInk(["server/index.ts", "README.md", "tests/e2e/board.spec.ts", "client/package.json"])).toBe(false);
  });
});
