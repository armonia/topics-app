/** The node's sign of life for a run.  @covers KANBAN-77 */
import { describe, expect, test } from "bun:test";
import { runAliveAt } from "./node-run-liveness";

const WT = "/nonexistent-wt/run-1";
const deps = (cwds: string[], touched: number | null) => ({
  cwds: async () => new Map(cwds.map((c, i) => [i + 100, c])),
  now: () => 5_000,
  touchedAt: () => touched,
});

describe("runAliveAt", () => {
  test("a process working inside the worktree is a beat now", async () => {
    expect(await runAliveAt(WT, deps([`${WT}/packages/app`], 1_000))).toBe(5_000);
  });
  test("no process in the worktree: the newest change of the worktree", async () => {
    expect(await runAliveAt(WT, deps(["/nonexistent-wt/run-10", "/tmp"], 1_000))).toBe(1_000);
  });
  test("no worktree: nothing to say", async () => {
    expect(await runAliveAt(null, deps([WT], 1_000))).toBeNull();
  });
});
