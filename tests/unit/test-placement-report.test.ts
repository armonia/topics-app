import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

describe("test-placement-report CLI", () => {
  test("runs without --hours and reads the file argument", () => {
    const dir = mkdtempSync(join(tmpdir(), "placement-"));
    const file = join(dir, "runs.jsonl");
    writeFileSync(file, "");
    const out = Bun.spawnSync(["bun", "scripts/test-placement-report.ts", file]);
    rmSync(dir, { recursive: true, force: true });
    expect(out.exitCode).toBe(0);
    expect(out.stdout.toString()).toContain("last 48 h");
  });
});
