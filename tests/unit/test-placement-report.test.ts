import { describe, expect, test } from "bun:test";
/** @covers MACHINE-30 */
import { parseRunLog, summarizePlacement } from "../../scripts/test-placement-report-lib";

describe("test placement report", () => {
  const now = 1_000_000_000_000;
  test("groups by machine, drops short and old runs, skips bad lines", () => {
    const text = [
      JSON.stringify({ machine: "a", startedAt: now - 1000, seconds: 120 }),
      JSON.stringify({ machine: "a", startedAt: now - 2000, seconds: 60 }),
      JSON.stringify({ machine: "b", startedAt: now - 3000, seconds: 10 }),
      JSON.stringify({ machine: "b", startedAt: now - 72 * 3600_000, seconds: 500 }),
      "{torn",
    ].join("\n");
    expect(summarizePlacement(parseRunLog(text), now)).toEqual([{ machine: "a", runs: 2, totalSeconds: 180 }]);
  });
});
