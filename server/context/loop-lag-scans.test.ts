/**
 * @covers LOOPLAG-01
 * THE BACKGROUND SCANS DO NOT HOLD THE EVENT LOOP.
 *
 * Measured on the live node: `ToolUsageIndex.scanRound` (synchronous readdir/stat over thousands of transcripts) and
 * `indiceRigheMain` (splitting ~150k lines of `git grep`) blocked the loop for seconds under load. Both now hand the
 * loop back in slices; this counts the turns a ticker gets while they run.
 *
 * NO CLOCK: a 200 ms stopwatch also measures the neighbours of a loaded runner. What is counted is the work between
 * two turns of the loop (files listed, lines walked): a scan that holds the loop gives the ticker a handful of turns,
 * one that slices gives it one per slice, whatever the speed of the machine.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolUsageIndex } from "./tool-usage";
import { indiceRigheMain } from "../../scripts/lib/git/landing-verdict";


/** Runs `work` while a ticker counts the turns the loop gets: one per slice of work if the scan hands the turn back. */
async function turnsDuring<T>(work: () => Promise<T>): Promise<{ result: T; ticks: number }> {
  let running = true;
  let ticks = 0;
  const tick = () => {
    ticks++;
    if (running) setImmediate(tick);
  };
  setImmediate(tick);
  const result = await work();
  running = false;
  await new Promise<void>((r) => setImmediate(r));
  return { result, ticks };
}

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("loop-lag: background scans", () => {
  test("scanRound lists thousands of transcripts without holding the loop", async () => {
    const root = mkdtempSync(join(tmpdir(), "loop-lag-scan-"));
    roots.push(root);
    for (let d = 0; d < 10; d++) {
      mkdirSync(join(root, `p${d}`));
      for (let f = 0; f < 400; f++) writeFileSync(join(root, `p${d}`, `s${f}.jsonl`), "");
    }
    const index = new ToolUsageIndex(() => root, async () => ({ names: [], entryPoint: null }), 0);
    const { ticks } = await turnsDuring(() => index.scanRound());
    expect(index.newest(5000)).toHaveLength(4000);
    // The synchronous listing never gave the turn back (a handful of ticks at most); the batched one does every 64
    // files: 4000 / 64 = 62 turns, and a batch of 400 (a whole directory at once) would give about 10.
    expect(ticks).toBeGreaterThanOrEqual(50);
  }, 30_000);

  test("indiceRigheMain indexes a large tree without holding the loop", async () => {
    const line = (i: number) => `    const distinctiveLine${i} = computeSomethingLong("argument number ${i}", ${i});`;
    const stdout = Array.from({ length: 1_000_000 }, (_, i) => (i % 3 === 0 ? "short;" : line(i))).join("\n");
    const { result, ticks } = await turnsDuring(() =>
      indiceRigheMain("/unused", "main", async () => ({ code: 0, stdout, stderr: "" })),
    );
    expect(result.has(line(1).trim())).toBe(true);
    expect(result.has("short;")).toBe(false);
    // The index gives the turn back every 5000 lines: 200 turns for the million. A walk in one piece gives about one.
    expect(ticks).toBeGreaterThanOrEqual(100);
  }, 30_000);
});
