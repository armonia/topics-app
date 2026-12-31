/**
 * @covers LAND-08
 * A MEASURE WITH NO OUTCOME NEVER SENDS A REVIEW CARD BACK TO WORK.
 *
 * On 30/12/2026 a restart on a node sent 80 cards idle in review back to their
 * agents with "the bar gave no outcome": the boards declared no check, so there
 * was nothing to measure and nothing to fix, and most cards were copies of
 * cards the origin board had already closed. Exercised through the router and
 * the real task service, with a new router standing in for the restart.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { createTaskService, type TaskService } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

const NOTE = "La barra non ha dato un esito"; // allow-italian: the board note under test
const COMMIT = "abc1234def";

describe("the review sweep on a card with no verdict", () => {
  let db: Database; let svc: TaskService;
  const realNow = Date.now;
  let now = 0;

  beforeEach(() => { db = freshDb(); svc = createTaskService(db); now = realNow(); Date.now = () => now; });
  afterEach(() => { Date.now = realNow; });

  /** A server boot: a new router over the same database. */
  function boot() {
    let sweep!: () => Promise<number>;
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => null,
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
    } as Parameters<typeof createTasksRouter>[2]);
    return { router, sweep };
  }

  async function reviewCard(router: ReturnType<typeof createTasksRouter>, key: string | null = null): Promise<string> {
    const made = await (await call(router, "POST", "/api/boards/pX/tasks", { text: `card ${key ?? ""}` }))!.json();
    const dayAgo = new Date(now - 26 * 3_600_000).toISOString();
    db.prepare(
      "UPDATE tasks SET status = 'review', created_at = ?, updated_at = ?, delivery_branch = 'topics/y', delivery_commit = ?, checks_state = NULL, claude_task_id = ? WHERE id = ?",
    ).run(dayAgo, dayAgo, COMMIT, key, made.id);
    return made.id as string;
  }

  /** Sweeps 31 minutes apart, past every remeasure pause; the measures they start are left to settle. */
  async function rounds(sweep: () => Promise<number>, n: number): Promise<void> {
    for (let i = 0; i < n; i++) {
      await sweep();
      await Bun.sleep(20);
      now += 31 * 60_000;
    }
  }

  const notes = (id: string) => svc.get(id)!.comments.filter((c) => c.content.includes(NOTE));

  test("no declared check: three cards idle for a day survive a restart untouched and unannotated", async () => {
    const first = boot();
    const ids = [await reviewCard(first.router), await reviewCard(first.router), await reviewCard(first.router)];
    await rounds(boot().sweep, 6);
    for (const id of ids) {
      expect(svc.get(id)!.task.status).toBe("review");
      expect(notes(id)).toEqual([]);
      expect(svc.get(id)!.task.humanAsk ?? null).toBeNull();
    }
    const tried = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE remeasure_tries IS NOT NULL AND remeasure_tries > 0").get() as { n: number };
    expect(tried.n).toBe(0);
  });

  test("a declared check with no outcome: the card stays in review with one note", async () => {
    const { router, sweep } = boot();
    const id = await reviewCard(router);
    svc.updateBoardSettings("pX", { reviewChecks: [{ name: "gates", cmd: "true" }] });
    await rounds(sweep, 7);
    await rounds(boot().sweep, 3);
    expect(svc.get(id)!.task.status).toBe("review");
    expect(notes(id)).toHaveLength(1);
  });

  test("a node's mirror of another board's card is never measured, annotated or restarted", async () => {
    const { router, sweep } = boot();
    const id = await reviewCard(router, "node-run:origin-card-1");
    svc.updateBoardSettings("pX", { reviewChecks: [{ name: "gates", cmd: "true" }] });
    db.prepare("UPDATE tasks SET checks_state = 'fail', checks_commit = ? WHERE id = ?").run(COMMIT, id);
    await rounds(sweep, 6);
    expect(svc.get(id)!.task.status).toBe("review");
    expect(notes(id)).toEqual([]);
  });

  test("a node's mirror never shows as waiting for checks: nothing here will run them", async () => {
    const { router } = boot();
    svc.updateBoardSettings("pX", { reviewChecks: [{ name: "gates", cmd: "true" }] });
    const own = await reviewCard(router);
    const mirror = await reviewCard(router, "node-run:origin-card-2");
    const queued = { at: { key: "board.review.at.checks_queued" } };
    expect(svc.get(own)!.task.reviewPlace).toMatchObject(queued);
    expect(svc.get(mirror)!.task.reviewPlace).not.toMatchObject(queued);
  });
});
