/**
 * THE MEMORY PRICE OF A CARD, measured on its own checks.
 *
 * The admission gate used to price one more agent at the footprint of the live
 * sessions, which on the native runtime never includes a card: its tools and
 * checks are children of the server. Three things are measured here:
 *  1. A check round records ITS PEAK (the highest tree reading of any command,
 *     not the last), under the card's id.
 *  2. The ledger keeps one number per card: delivering twice replaces, it does
 *     not vote twice.
 *  3. The capacity route prices one agent from that ledger, the same list the
 *     gate reads, so the panel and the gate agree.
 * @covers KANBAN-75
 * @covers MACHINE-39
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { CARD_PEAK_FUTURE_SLACK_MS, CARD_PEAK_MAX_AGE_MS, _resetCardMemPeaks, cardObservedPeakGB, measuredCardPeaksGB, recentCardMemPeaksGB, recordCardLiveTree, recordCardMemPeak, loadCardPeaksFile } from "./card-memory-peaks";
import { runReviewChecks } from "../services/review-checks";
import { computeDispatchCapacity } from "../services/dispatch-capacity";

let cwd = "";
beforeAll(() => { cwd = mkdtempSync(join(tmpdir(), "card-mem-peaks-")); });
afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });
beforeEach(() => { _resetCardMemPeaks(); });

describe("the price list is per card", () => {
  test("a check round records the peak of its heaviest command, under the card", async () => {
    // The first command's tree reads 4 GB, the second's 1 GB: the round's peak
    // is the first, and a runner that kept the last reading would say 1.
    const byPid = new Map<number, number>();
    const runs = await runReviewChecks(
      [{ name: "shards", cmd: "sleep 0.3" }, { name: "lint", cmd: "sleep 0.3" }],
      {
        cwd,
        taskId: "card-a",
        missingInstallRoots: () => [],
        treeSampleMs: 40,
        sampleTreeKB: async (pid) => {
          if (!byPid.has(pid)) byPid.set(pid, byPid.size === 0 ? 4_000_000 : 1_000_000);
          return byPid.get(pid)!;
        },
      },
    );
    expect(runs.every((r) => r.ok)).toBe(true);
    const peaks = recentCardMemPeaksGB();
    expect(peaks).toHaveLength(1);
    expect(peaks[0]!).toBeCloseTo(4_000_000 / (1024 * 1024), 6);
  });

  test("one number per card: a second delivery replaces the first", () => {
    recordCardMemPeak("card-a", 3);
    recordCardMemPeak("card-b", 5);
    recordCardMemPeak("card-a", 7);
    expect(recentCardMemPeaksGB()).toEqual([5, 7]);
  });

  test("the capacity route prices one agent from the same ledger the gate reads", () => {
    for (const id of ["c1", "c2", "c3"]) recordCardMemPeak(id, 5);
    const cap = computeDispatchCapacity(0, () => null, false, () => 20);
    expect(cap.agentCostMemGB).toBe(5);
  });
});

describe("the measured ledger behind the gate", () => {
  test("a completed round is measured; a round still in flight is not a measurement", () => {
    recordCardLiveTree("run", 3 * 1024);
    expect(measuredCardPeaksGB()).toEqual([]);
    // ... but it is the card's own peak for the reserve while it runs.
    expect(cardObservedPeakGB("run")).toBe(3);
    recordCardLiveTree("run", 2 * 1024);
    expect(cardObservedPeakGB("run")).toBe(3);
  });

  test("a round that was cut leaves nothing behind", async () => {
    const ac = new AbortController();
    const runs = runReviewChecks([{ name: "slow", cmd: "sleep 1" }], {
      cwd, taskId: "cut", signal: ac.signal, missingInstallRoots: () => [], treeSampleMs: 30,
      sampleTreeKB: async () => 9_000_000,
    });
    setTimeout(() => ac.abort(), 150);
    await runs.catch(() => undefined);
    expect(measuredCardPeaksGB()).toEqual([]);
    expect(cardObservedPeakGB("cut")).toBeNull();
  });

  test("a measurement older than the window no longer counts", () => {
    const now = 1_000_000_000_000;
    recordCardMemPeak("old", 5, now - CARD_PEAK_MAX_AGE_MS - 1);
    recordCardMemPeak("fresh", 2, now - 1000);
    expect(measuredCardPeaksGB(now)).toEqual([2]);
  });

  test("the peaks survive a restart through the file", () => {
    const file = join(cwd, "sub", "peaks.json");
    loadCardPeaksFile(file);
    recordCardMemPeak("a", 2.5);
    recordCardMemPeak("b", 1.5);
    _resetCardMemPeaks();
    expect(measuredCardPeaksGB()).toEqual([]);
    loadCardPeaksFile(file);
    expect(measuredCardPeaksGB().sort()).toEqual([1.5, 2.5]);
  });

  test("an unreadable file starts empty and never throws", () => {
    const file = join(cwd, "broken.json");
    writeFileSync(file, "{not json");
    expect(() => loadCardPeaksFile(file)).not.toThrow();
    expect(measuredCardPeaksGB()).toEqual([]);
  });
});

describe("the registry file and what it accepts", () => {
  test("a write goes through a temporary file and a rename: no torn file, no leftover", () => {
    const dir = mkdtempSync(join(tmpdir(), "peaks-atomic-"));
    const file = join(dir, "peaks.json");
    loadCardPeaksFile(file);
    recordCardMemPeak("a", 1.5);
    recordCardMemPeak("b", 2.5);
    expect(JSON.parse(readFileSync(file, "utf8")).map((r: { taskId: string }) => r.taskId)).toEqual(["a", "b"]);
    expect(readdirSync(dir)).toEqual(["peaks.json"]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a reading dated in the future beyond a few minutes is not a measurement", () => {
    const now = Date.now();
    recordCardMemPeak("ok", 1, now + CARD_PEAK_FUTURE_SLACK_MS - 1000);
    recordCardMemPeak("clock", 2, now + CARD_PEAK_FUTURE_SLACK_MS + 60_000);
    expect(measuredCardPeaksGB(now)).toEqual([1]);
  });

  test("a figure above the machine's memory is refused, in memory and from the file", () => {
    const huge = totalmem() / 1e9 + 1;
    recordCardMemPeak("big", huge);
    expect(recentCardMemPeaksGB()).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "peaks-huge-"));
    const file = join(dir, "peaks.json");
    writeFileSync(file, JSON.stringify([
      { taskId: "big", gb: huge, at: Date.now() },
      { taskId: "future", gb: 1, at: Date.now() + 3_600_000 },
      { taskId: "fine", gb: 1, at: Date.now() },
    ]));
    loadCardPeaksFile(file);
    expect(recentCardMemPeaksGB()).toEqual([1]);
    rmSync(dir, { recursive: true, force: true });
  });
});
