/**
 * A HEAVY CHECK STARTS ON THE REMOTE QUEUE: ITS COMMAND IS NEVER BORN HERE.
 *
 * The queue command is a stub that records what it was handed; the check's
 * own command would leave a file behind if it ran on this machine.
 *
 * @covers MACHINE-40
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runReviewChecks } from "./review-checks";
import { createHeavyCheckQueue } from "./heavy-check-queue";

let cwd = "";
beforeAll(() => { cwd = mkdtempSync(join(tmpdir(), "review-checks-heavy-queue-")); });
afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

describe("review checks through the heavy check queue", () => {
  test("an unmeasured check runs through the queue command and not here; the report keeps its command", async () => {
    const queue = createHeavyCheckQueue({ config: () => ({ command: "printf '%s' {cmd} > queued.txt", lightMaxMB: 512, lightMaxMs: 60_000 }) });
    const check = { name: "unit", cmd: "touch ran-here" };
    const runs = await runReviewChecks([check], { cwd, checkQueue: queue, missingInstallRoots: () => [] });
    expect(runs[0]!.ok).toBe(true);
    expect(runs[0]!.cmd).toBe("touch ran-here");
    expect(existsSync(join(cwd, "ran-here"))).toBe(false);
    expect(readFileSync(join(cwd, "queued.txt"), "utf8")).toBe("touch ran-here");
  }, 20_000);

  test("the control: with no queue configured the same check runs here", async () => {
    const queue = createHeavyCheckQueue({ config: () => ({ command: "", lightMaxMB: 512, lightMaxMs: 60_000 }) });
    const runs = await runReviewChecks([{ name: "unit", cmd: "touch ran-here-too" }], { cwd, checkQueue: queue, missingInstallRoots: () => [] });
    expect(runs[0]!.ok).toBe(true);
    expect(existsSync(join(cwd, "ran-here-too"))).toBe(true);
  }, 20_000);

  test("a local run is a measure: its tree peak and duration are recorded for the next routing", async () => {
    const recorded: { cmd: string; peakMB: number | null; ms: number }[] = [];
    const queue = { route: (c: { cmd: string }) => ({ where: "local" as const, cmd: c.cmd, reason: "test" }), record: (c: { cmd: string }, peakMB: number | null, ms: number) => { recorded.push({ cmd: c.cmd, peakMB, ms }); } };
    await runReviewChecks([{ name: "light", cmd: "true" }], { cwd, checkQueue: queue, missingInstallRoots: () => [], sampleTreeKB: async () => 4096, treeSampleMs: 5 });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.cmd).toBe("true");
  }, 20_000);
});
