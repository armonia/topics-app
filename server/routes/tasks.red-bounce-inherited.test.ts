/**
 * @covers LAND-15
 * A RED THE CARD INHERITED WAITS, IT IS NOT SENT BACK (`services/red-bounce.ts`, `holdInheritedRed`).
 * The check is red on main too: the card keeps its place in review with a wait reason, gets no send-back
 * comment, and is measured again from scratch once main no longer shows that check red.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { createTaskService, type TaskService } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { INHERITED_RED_WAIT, RED_BOUNCE_NOTE, inheritedRed } from "../services/red-bounce";
import type { MainCiPort } from "../services/main-ci-watch";

describe("an inherited red waits instead of bouncing", () => {
  let db: Database; let svc: TaskService; let sweep: (() => Promise<number>) | null = null;
  let mainFailed: string[] = []; let pendingTip = false;
  const cwd = mkdtempSync(join(tmpdir(), "tasks-red-inherited-"));
  const port: MainCiPort = {
    recent: async () => [...(pendingTip ? [{ sha: "p".repeat(40), at: Math.floor(Date.now() / 1000), subject: "pending tip" }] : []), { sha: "m".repeat(40), at: Math.floor(Date.now() / 1000), subject: "main tip" }],
    verdict: async (sha: string) => (sha.startsWith("p") ? { state: "pending", failed: [], url: null } : mainFailed.length ? { state: "fail", failed: mainFailed, url: null } : { state: "pass", failed: [], url: null }),
    entersAt: async () => false,
  };

  beforeEach(() => { db = freshDb(); svc = createTaskService(db); sweep = null; mainFailed = []; pendingTip = false; });
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  async function inReview() {
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      mainCiPort: async () => port,
      taskCheckoutRef: async () => ({ cwd, commit: "abc1234" }),
      realignForChecks: async () => ({ ok: true, note: null }),
      taskDeliveryRef: async () => ({ branch: "topics/red", commit: "abc1234", repoPath: "/repo" }),
      ownCommitFiles: async () => [{ path: "server/lib/x.ts", added: true }],
      deliveryFiles: async () => ["server/lib/x.ts"],
      deliveryReferenced: async () => [],
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
    } as Parameters<typeof createTasksRouter>[2]);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "sistema i test" }))!.json();
    // Straight to review: this test is about what happens to a red card there, not about the delivery gate.
    db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(task.id);
    svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: false, reviewChecks: [{ name: "ok", cmd: "true" }] });
    return task.id as string;
  }

  function turnRed(id: string, check = "e2e-ci") {
    const runs = [{ name: check, cmd: `bun run ${check}`, ok: false, code: 1, ms: 900, timedOut: false, tail: "FAIL" }];
    db.prepare("UPDATE tasks SET checks_state = 'fail', checks_commit = 'abc1234', checks_json = ?, delivery_commit = 'abc1234', delivery_branch = 'topics/red', status = 'review' WHERE id = ?")
      .run(JSON.stringify(runs), id);
  }

  test("a check red on main too keeps the card in review with the wait reason and no send-back", async () => {
    const id = await inReview();
    mainFailed = ["e2e (3)"];
    turnRed(id);
    await sweep!();
    const after = svc.get(id)!;
    expect(after.task.status).toBe("review");
    expect(after.task.waitReason).toBe(`${INHERITED_RED_WAIT}e2e-ci`);
    expect(after.comments.some((c) => c.content.startsWith(RED_BOUNCE_NOTE))).toBe(false);
  }, 30_000);

  test("when main turns green the wait is released and the card is measured again", async () => {
    const id = await inReview();
    mainFailed = ["e2e (3)"];
    turnRed(id);
    await sweep!();
    mainFailed = [];
    await sweep!();
    const row = db.query("SELECT wait_reason AS w, checks_state AS s FROM tasks WHERE id = ?").get(id) as { w: string | null; s: string | null };
    expect(row.w).toBeNull();
    expect(row.s).not.toBe("fail");
  }, 30_000);

  test("a check red only on the card still bounces", async () => {
    const id = await inReview();
    mainFailed = ["other-job"];
    turnRed(id);
    await sweep!();
    expect(svc.get(id)!.task.status).toBe("in_progress");
  }, 30_000);

  test("a pending newest commit of main does not hide the red of the last concluded one", async () => {
    const id = await inReview();
    mainFailed = ["e2e (1)"];
    pendingTip = true;
    turnRed(id);
    await sweep!();
    expect(svc.get(id)!.task.waitReason).toBe(`${INHERITED_RED_WAIT}e2e-ci`);
  }, 30_000);

  test("the card checks map to the real job names of main", () => {
    expect(inheritedRed(["unit-ci"], ["unit"], () => 0)).toBe("unit-ci");
    expect(inheritedRed(["gates-ci"], ["gates-2"], () => 0)).toBe("gates-ci");
    expect(inheritedRed(["gates:fast"], ["gates"], () => 0)).toBe("gates:fast");
    expect(inheritedRed(["e2e-ci"], ["unit", "check"], () => 0)).toBeNull();
  });
});
