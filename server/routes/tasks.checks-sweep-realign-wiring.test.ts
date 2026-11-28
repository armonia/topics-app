/**
 * THE SWEEP'S REMEASURE MUST NOT DROP THE REALIGN'S COMMIT.  @covers KANBAN-15
 *
 * `remeasureInReview` calls `runChecksGate` with no `checkout` override: for
 * a planted node branch `taskCheckoutRef` answers null, so the realign it
 * runs there has nowhere to land its commit and `runChecksGate` answers
 * null. The sweep then falls through to `nodeMeter.measure`, whose own
 * `checkout`-carrying call must do the realign (and the reattach) that the
 * first one could not use, instead of measuring the stale commit the task
 * row still carries.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

describe("sweep remeasure of a node delivery (taskCheckoutRef null for a planted branch)", () => {
  let db: Database;
  const cwd = mkdtempSync(join(tmpdir(), "tasks-sweep-realign-wiring-"));
  beforeEach(() => { db = freshDb(); });
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  test("the realign's commit reaches the meter's lease", async () => {
    const reattached: string[] = [];
    let branchTip = "aaaaaaa1";
    let head = "aaaaaaa1";
    let sweep: (() => Promise<number>) | null = null;
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => null,
      realignForChecks: async () => branchTip === "aaaaaaa1" ? (branchTip = "bbbbbbb2", { ok: true, note: null, commit: "bbbbbbb2" }) : { ok: true, note: null },
      nodeDeliveryCheckout: async () => ({
        cwd,
        head: async () => head,
        reattach: async (c: string) => { reattached.push(c); head = c; return true; },
        release: async () => {},
      }),
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
    } as unknown as Parameters<typeof createTasksRouter>[2]);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "consegna nodo" }))!.json();
    await call(router, "PATCH", `/api/boards/${task.projectId}/settings`, { reviewChecks: [{ name: "bar", cmd: "exit 0" }] });
    db.run("UPDATE tasks SET status = 'review', delivery_branch = 'topics/node', delivery_commit = 'aaaaaaa1' WHERE id = ?", [task.id]);

    await sweep!();

    for (let i = 0; i < 100; i++) {
      const row = db.query("SELECT checks_state AS s FROM tasks WHERE id = ?").get(task.id) as { s: string | null };
      if (row.s) break;
      await Bun.sleep(100);
    }

    expect(reattached).toEqual(["bbbbbbb2"]);
  });
});
