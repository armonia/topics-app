import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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

describe("test placement report CLI", () => {
  test("reads the logs named by TEST_PLACEMENT_LOGS without --lines flags", () => {
    const dir = mkdtempSync(join(tmpdir(), "placement-"));
    try {
      const runs = join(dir, "runs.jsonl");
      const hook = join(dir, "hook.log");
      const remote = join(dir, "remote.log");
      writeFileSync(runs, "");
      const stamp = new Date().toISOString().slice(0, 19).replace("T", " ");
      writeFileSync(hook, `${stamp} decided local\n`);
      writeFileSync(remote, `${stamp} run on box\n`);
      const out = spawnSync("bun", [join(import.meta.dir, "..", "..", "scripts", "test-placement-report.ts"), runs], {
        encoding: "utf8",
        env: { ...process.env, TEST_PLACEMENT_LOGS: `hook=${hook}\nremote=${remote}` },
      });
      expect(out.status).toBe(0);
      expect(out.stdout).toContain("hook: 1 lines");
      expect(out.stdout).toContain("remote: 1 lines");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
