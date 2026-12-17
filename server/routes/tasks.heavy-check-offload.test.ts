/**
 * A HEAVY LOCAL CHECK LEAVES THE MAC WHEN THE BOARD READS ITS KIND FROM CI.  @covers MACHINE-42
 *
 * The touched-tests command is the heavy one of a delivery (a unit run on this
 * machine). On a board that already reads the unit suite from the pull request
 * CI, and with no measured median peak under the threshold, the round drops
 * it: the CI row gives the verdict, the command never starts, the card says
 * why. Measured light, it runs here as before.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { _resetReviewChecksStop } from "../services/review-checks-brakes";
import { TOUCHED_TESTS_CHECK } from "../services/review-checks";
import { _resetHeavyChecks, heavyCheckQueueView, recordCheckPeak } from "../services/heavy-check-route";
import { UNIT_CI_CHECK, type CheckRun } from "../../shared/board";

describe("a delivery on a board that reads unit from CI", () => {
  let db: Database; let broadcasts: unknown[];
  const roots: string[] = [];

  beforeEach(() => { db = freshDb(); broadcasts = []; });
  afterEach(() => { _resetReviewChecksStop(); _resetHeavyChecks(); });
  afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

  function worktree(): string {
    const cwd = mkdtempSync(join(tmpdir(), "tasks-heavy-offload-"));
    roots.push(cwd);
    mkdirSync(join(cwd, "node_modules"));
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { "test:touched:review": "node -e \"require('fs').writeFileSync('ran.marker','1')\"" } }));
    return cwd;
  }

  async function deliver(cwd: string) {
    const ciSaw: string[][] = [];
    const router = createTasksRouter(makeCtx(db, broadcasts), undefined, {
      taskCheckoutRef: async () => ({ cwd, commit: "abc1234" }),
      realignForChecks: async () => ({ ok: true, note: null }),
      ciEvidence: async (input: { checks: { cmd: string }[] }) => {
        ciSaw.push(input.checks.map((c) => c.cmd));
        return [{ name: UNIT_CI_CHECK.name, cmd: UNIT_CI_CHECK.cmd, ok: true, code: 0, ms: 1, timedOut: false, tail: "green" } satisfies CheckRun];
      },
    } as Parameters<typeof createTasksRouter>[2]);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "consegna" }))!.json();
    db.prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(task.id);
    await call(router, "POST", `/api/sessions/s1/tasks/${task.id}/comments`, { content: "fatto" });
    await call(router, "PATCH", `/api/boards/${task.projectId}/settings`, { reviewChecks: [{ name: "ci", cmd: UNIT_CI_CHECK.cmd }] });
    const resp = (await call(router, "PATCH", `/api/sessions/s1/tasks/${task.id}`, {
      status: "review", summary: "riassunto della consegna", legMs: 20_000,
    }))!;
    const runs = JSON.parse(String((db.prepare("SELECT checks_json FROM tasks WHERE id = ?").get(task.id) as { checks_json: string }).checks_json)) as CheckRun[];
    const notes = (db.prepare("SELECT content FROM task_comments WHERE task_id = ?").all(task.id) as { content: string }[]).map((r) => r.content);
    return { resp, runs, notes, ciSaw };
  }

  test("unmeasured: the command never starts, CI gives the verdict, the card says why, the queue empties at the end", async () => {
    const cwd = worktree();
    const d = await deliver(cwd);
    expect(d.resp.status).toBe(200);
    expect(d.runs.map((r) => r.cmd)).toEqual([UNIT_CI_CHECK.cmd]);
    expect(existsSync(join(cwd, "ran.marker"))).toBe(false);
    expect(d.notes.some((n) => n.includes("fuori dal Mac") && n.includes(TOUCHED_TESTS_CHECK.name))).toBe(true);
    expect(heavyCheckQueueView([]).entries).toEqual([]);
  });

  test("measured light: it runs here, after the CI verdict, as before", async () => {
    for (const gb of [0.3, 0.4, 0.35]) recordCheckPeak(TOUCHED_TESTS_CHECK.cmd, gb);
    const cwd = worktree();
    const d = await deliver(cwd);
    expect(d.runs.map((r) => r.cmd)).toEqual([UNIT_CI_CHECK.cmd, TOUCHED_TESTS_CHECK.cmd]);
    expect(existsSync(join(cwd, "ran.marker"))).toBe(true);
  });
});
