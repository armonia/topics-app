/**
 * The memory brakes of a round whose heavy checks go to the remote node: the
 * wait for this machine's memory and the card's recorded peak.
 *
 * @covers HEAVY-REMOTE-01
 * @covers KANBAN-LAND-NODE-QUEUE-02
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckRun, ReviewCheck } from "../../shared/board-contract";
import { HEAVY_PROBE_ENV, HEAVY_QUEUE_ENV } from "../lib/remote-check";
import { _resetCardMemPeaks, cardMemPeakGB, recordCardMemPeak } from "../lib/card-memory-peaks";
import type { HeldMemory, SwapVerdict } from "./mem-signal";
import type { MemoryFloor } from "./review-checks-brakes";
import { runReviewChecks } from "./review-checks";

const TEMPLATE = "contact-node {cwd} {cmd}";
const CALM: SwapVerdict = { sustained: false, pagesReadBackPerS: 1, debtGBPerMin: 0, swapPct: null, coveredMs: 60_000 };
const low: HeldMemory = { measurable: true, latestGB: 1, heldGB: 1, coveredMs: 120_000 };
const heavy: ReviewCheck = { name: "e2e", cmd: "bun run test:e2e" };
const light: ReviewCheck = { name: "lint", cmd: "bun run lint" };
const GB_KB = 1024 * 1024;

/** Always under the floor: a command that waits for it waits `maxWaitMs`. */
function starvedFloor(): { floor: MemoryFloor; reads: () => number } {
  let n = 0;
  return {
    floor: { held: () => { n++; return low; }, swap: () => CALM, floorGB: () => 6, maxWaitMs: 5_000, pollMs: 10 },
    reads: () => n,
  };
}

type FakeOpts = { onTreeKB?: (kb: number) => void };
const ok = (c: ReviewCheck): CheckRun => ({ name: c.name, cmd: c.cmd, ok: true, code: 0, ms: 1, timedOut: false, tail: "" });

/** A node that answers (`contact` 0) or is down (`contact` 255); each command reports `treeKB` as its local tree. */
function fakeSpawn(contact: 0 | 255, treeKB: (cmd: string) => number) {
  return async (c: ReviewCheck, o: FakeOpts): Promise<CheckRun> => {
    o.onTreeKB?.(treeKB(c.cmd));
    if (c.cmd.startsWith("contact-node") && contact !== 0) return { ...ok(c), ok: false, code: contact };
    return ok(c);
  };
}

describe("remote heavy checks and the memory brakes", () => {
  let previous: string | undefined;
  beforeEach(() => { previous = process.env[HEAVY_QUEUE_ENV]; process.env[HEAVY_QUEUE_ENV] = TEMPLATE; _resetCardMemPeaks(); });
  afterEach(() => {
    if (previous === undefined) delete process.env[HEAVY_QUEUE_ENV];
    else process.env[HEAVY_QUEUE_ENV] = previous;
    _resetCardMemPeaks();
  });

  test("a check sent to the node does not wait for this machine's memory", async () => {
    const { floor, reads } = starvedFloor();
    const t0 = Date.now();
    const runs = await runReviewChecks([heavy], {
      cwd: "/w", memoryFloor: floor, missingInstallRoots: () => [], spawn: fakeSpawn(0, () => 1),
    });
    expect(runs[0].ranOn).toBe("remote");
    expect(reads()).toBe(0);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  test("a check that falls back here still waits for this machine's memory", async () => {
    const { floor, reads } = starvedFloor();
    const runs = await runReviewChecks([heavy], {
      cwd: "/w", memoryFloor: { ...floor, maxWaitMs: 100 }, missingInstallRoots: () => [], spawn: fakeSpawn(255, () => 1),
    });
    expect(runs[0].ranOn).toBe("local");
    expect(reads()).toBeGreaterThan(0);
  });

  test("a round with a check on the node does not lower the card's recorded peak", async () => {
    recordCardMemPeak("card-r", 8);
    const runs = await runReviewChecks([light, heavy], {
      cwd: "/w", taskId: "card-r", missingInstallRoots: () => [],
      spawn: fakeSpawn(0, (cmd) => (cmd.includes("lint") ? GB_KB : 10_000)),
    });
    expect(runs.map((r) => r.ranOn)).toEqual([undefined, "remote"]);
    expect(cardMemPeakGB("card-r")).toBe(8);
  });

  test("when the node is down the local run's peak is the card's reserve", async () => {
    recordCardMemPeak("card-l", 1);
    await runReviewChecks([light, heavy], {
      cwd: "/w", taskId: "card-l", missingInstallRoots: () => [],
      spawn: fakeSpawn(255, (cmd) => (cmd.startsWith("contact-node") ? 10_000 : cmd.includes("e2e") ? 6 * GB_KB : GB_KB)),
    });
    expect(cardMemPeakGB("card-l")).toBe(6);
  });

  test("a round cancelled during the node probe never starts its command, not even here", async () => {
    // Real processes: the abort lands while the probe sleeps, so the command's own listener would come too late.
    const cwd = mkdtempSync(join(tmpdir(), "review-checks-cancelled-probe-"));
    const probe = process.env[HEAVY_PROBE_ENV];
    process.env[HEAVY_QUEUE_ENV] = "sh -c {cmd}";
    process.env[HEAVY_PROBE_ENV] = "sleep 1";
    try {
      const cancel = new AbortController();
      setTimeout(() => cancel.abort(), 500);
      const runs = await runReviewChecks([{ name: "unit", cmd: "echo test:unit > started; sleep 12" }], {
        cwd, signal: cancel.signal, missingInstallRoots: () => [],
      });
      expect(existsSync(join(cwd, "started"))).toBe(false);
      expect(runs.some((r) => r.ok)).toBe(false);
    } finally {
      if (probe === undefined) delete process.env[HEAVY_PROBE_ENV];
      else process.env[HEAVY_PROBE_ENV] = probe;
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
