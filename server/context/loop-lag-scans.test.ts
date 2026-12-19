/**
 * @covers LOOPLAG-01
 * THE BACKGROUND SCANS DO NOT HOLD THE EVENT LOOP.
 *
 * Measured on the live node: `ToolUsageIndex.scanRound` (synchronous readdir/stat over thousands of transcripts) and
 * `indiceRigheMain` (splitting ~150k lines of `git grep`) blocked the loop for seconds under load. Both now hand the
 * loop back in slices; this measures the longest gap a ticker sees while they run.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolUsageIndex } from "./tool-usage";
import { indiceRigheMain } from "../services/landing-verdict";

const BUDGET_MS = 200;

/** Runs `work` while a ticker measures the longest stretch the loop was not available. */
async function maxBlockDuring<T>(work: () => Promise<T>): Promise<{ result: T; maxMs: number; ticks: number }> {
  let last = performance.now();
  let maxMs = 0;
  let running = true;
  let ticks = 0;
  const tick = () => {
    const now = performance.now();
    maxMs = Math.max(maxMs, now - last);
    last = now;
    ticks++;
    if (running) setImmediate(tick);
  };
  setImmediate(tick);
  const result = await work();
  running = false;
  await new Promise<void>((r) => setImmediate(r));
  maxMs = Math.max(maxMs, performance.now() - last);
  return { result, maxMs, ticks };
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
    const { maxMs, ticks } = await maxBlockDuring(() => index.scanRound());
    expect(index.newest(5000)).toHaveLength(4000);
    // The synchronous listing never gave the turn back (a handful of ticks at most); the batched one does every 64 files.
    expect(ticks).toBeGreaterThan(30);
    expect(maxMs).toBeLessThan(BUDGET_MS);
  }, 30_000);

  test("indiceRigheMain indexes a large tree without holding the loop", async () => {
    const line = (i: number) => `    const distinctiveLine${i} = computeSomethingLong("argument number ${i}", ${i});`;
    const stdout = Array.from({ length: 1_000_000 }, (_, i) => (i % 3 === 0 ? "short;" : line(i))).join("\n");
    const { result, maxMs } = await maxBlockDuring(() =>
      indiceRigheMain("/unused", "main", async () => ({ code: 0, stdout, stderr: "" })),
    );
    expect(result.has(line(1).trim())).toBe(true);
    expect(result.has("short;")).toBe(false);
    expect(maxMs).toBeLessThan(BUDGET_MS);
  }, 30_000);
});
