/**
 * @covers LAND-15, LOOPLAG-01
 * THE AUTO-LAND SWEEP DOES NOT HOLD THE EVENT LOOP.
 *
 * Measured on the live node: `sweepAutoLand` -> `bounceTechnicalAsk` read every review card with all its comments
 * and never gave the turn back, so blocks of 2-8 s starved timers and requests. The sweep now yields between cards
 * and does not re-read a card whose row did not change.
 *
 * NO CLOCK: a stopwatch also measures the neighbours of a loaded runner (222 ms on an unchanged sweep). What is
 * counted is the work itself, the comment rows the sweep loads between two turns of the loop. It does not see a
 * slowdown that loads no comments.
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
/** One thread per turn of the loop, plus whatever a note or two add: two full threads in one turn is a block. */
const MAX_ROWS_PER_TURN = COMMENTS_PER_CARD * 1.5;

describe("the auto-land sweep leaves the event loop free", () => {
  let db: Database; let svc: TaskService; let sweep: (() => Promise<number>) | null = null;
  const cwd = mkdtempSync(join(tmpdir(), "tasks-sweep-lag-"));

  /** Comment rows loaded since the probe last got a turn. */
  let loaded = 0;

  /** Counts every row any statement over `task_comments` hands back. Set up before the service prepares anything. */
  function countCommentRows(target: Database): void {
    for (const method of ["prepare", "query"] as const) {
      const original = target[method].bind(target) as (sql: string, ...rest: unknown[]) => any;
      (target as any)[method] = (sql: string, ...rest: unknown[]) => {
        const statement = original(sql, ...rest);
        if (!sql.includes("task_comments")) return statement;
        return new Proxy(statement, {
          get(st, key) {
            const value = st[key];
            if (typeof value !== "function") return value;
            if (key !== "all") return value.bind(st);
            return (...args: unknown[]) => { const rows = value.apply(st, args); loaded += rows.length; return rows; };
          },
        });
      };
    }
  }

  // The index every real database has (001-initial.sql): without it each comment written walks all 10,000.
  beforeEach(() => { db = freshDb(); db.run("CREATE INDEX idx_task_comments_task ON task_comments(task_id)"); countCommentRows(db); svc = createTaskService(db); sweep = null; });
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  /** Comment rows `work` loads: in all, and in the heaviest stretch the loop could not run anything else. */
  async function commentLoad(work: () => Promise<unknown>): Promise<{ total: number; perTurn: number }> {
    let running = true; let total = 0; let perTurn = 0;
    const settle = () => { total += loaded; perTurn = Math.max(perTurn, loaded); loaded = 0; };
    loaded = 0;
    const probe = (async () => {
      while (running) {
        await new Promise<void>((r) => setImmediate(r));
        settle();
      }
    })();
    await work();
    running = false; await probe;
    settle();
    return { total, perTurn };
  }

  test(`with ${CARDS} review cards of ${COMMENTS_PER_CARD} comments the sweep loads one thread per loop turn, and none twice`, async () => {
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

    const first = await commentLoad(() => sweep!());
    const second = await commentLoad(() => sweep!());

    console.info(`[sweep-lag] comment rows, first pass ${first.total} (${first.perTurn} in one turn), second ${second.total}`);
    // The first pass reads every thread: zero here would mean the counter went blind, not that the sweep got light.
    expect(first.total).toBeGreaterThanOrEqual(CARDS * COMMENTS_PER_CARD);
    expect(first.perTurn).toBeLessThanOrEqual(MAX_ROWS_PER_TURN);
    // Unchanged cards are not read again.
    expect(second.total).toBeLessThanOrEqual(MAX_ROWS_PER_TURN);
  }, 120_000);
});
