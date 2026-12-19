/**
 * @covers LAND-15, LOOPLAG-01
 * THE AUTO-LAND SWEEP DOES NOT HOLD THE EVENT LOOP.
 *
 * Measured on the live node: `sweepAutoLand` -> `bounceTechnicalAsk` read every review card with all its comments
 * and never gave the turn back, so blocks of 2-8 s starved timers and requests. The sweep now yields between cards
 * and does not re-read a card whose row did not change.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { createTaskService, type TaskService } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

const CARDS = 40;
const COMMENTS_PER_CARD = 250;
const MAX_BLOCK_MS = 200;

describe("the auto-land sweep leaves the event loop free", () => {
  let db: Database; let svc: TaskService; let sweep: (() => Promise<number>) | null = null;
  const cwd = mkdtempSync(join(tmpdir(), "tasks-sweep-lag-"));

  beforeEach(() => { db = freshDb(); svc = createTaskService(db); sweep = null; });
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  /** Longest stretch the loop could not run anything else while `work` ran. */
  async function longestBlock(work: () => Promise<unknown>): Promise<number> {
    let running = true; let max = 0;
    const probe = (async () => {
      let last = performance.now();
      while (running) {
        await new Promise<void>((r) => setImmediate(r));
        const now = performance.now();
        max = Math.max(max, now - last); last = now;
      }
    })();
    await work();
    running = false; await probe;
    return max;
  }

  test(`with ${CARDS} review cards of ${COMMENTS_PER_CARD} comments no stretch of the sweep passes ${MAX_BLOCK_MS} ms`, async () => {
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => ({ cwd, commit: "abc1234" }),
      realignForChecks: async () => ({ ok: true, note: null }),
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
    } as Parameters<typeof createTasksRouter>[2]);
    const ids: string[] = [];
    for (let i = 0; i < CARDS; i++) {
      const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: `card ${i}` }))!.json();
      db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(task.id);
      for (let c = 0; c < COMMENTS_PER_CARD; c++) {
        svc.addComment({ taskId: task.id, author: "agent:abcdef12", kind: "comment", content: `step ${c} `.repeat(40) });
      }
      ids.push(task.id);
    }

    const first = await longestBlock(() => sweep!());
    const second = await longestBlock(() => sweep!());

    console.info(`[sweep-lag] first pass longest block ${first.toFixed(1)} ms, second ${second.toFixed(1)} ms`);
    expect(first).toBeLessThan(MAX_BLOCK_MS);
    expect(second).toBeLessThan(MAX_BLOCK_MS);
  }, 120_000);
});
