/**
 * THE ROUTE WIRING OF THE QUEUE DELEGATION.  @covers KANBAN-15
 *
 * With the merge queue on, a delivery whose e2e CI row got no result enters
 * review and skips the pre-check realign; anything else bounces as before.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { ciNotMeasured } from "../services/ci-evidence";
import { _resetReviewChecksStop } from "../services/review-checks-brakes";
import { QUEUE_DELEGATED_NOTE } from "../services/review-checks";
import { E2E_CI_CHECK, type CheckRun } from "../../shared/board";

type Mode = "on" | "off" | "unknown";

describe("a delivery with the e2e CI row unmeasured", () => {
  let db: Database;
  const cwd = mkdtempSync(join(tmpdir(), "tasks-queue-delegation-"));
  beforeEach(() => { db = freshDb(); });
  afterEach(() => { _resetReviewChecksStop(); });
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  async function deliver(mode: () => Promise<Mode>, row: CheckRun = ciNotMeasured(E2E_CI_CHECK, "no CI result in time")) {
    let realigns = 0;
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => ({ cwd, commit: "abc1234" }),
      realignForChecks: async () => { realigns += 1; return { ok: true, note: null }; },
      ciEvidence: async () => [row],
      mergeQueueMode: mode,
    } as Parameters<typeof createTasksRouter>[2]);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "consegna" }))!.json();
    db.prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(task.id);
    await call(router, "PATCH", `/api/boards/${task.projectId}/settings`, { reviewChecks: [{ name: "true", cmd: "true" }, { name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd }] });
    const resp = (await call(router, "PATCH", `/api/sessions/s1/tasks/${task.id}`, { status: "review", summary: "riassunto", legMs: 10_000 }))!;
    const status = (db.prepare("SELECT status FROM tasks WHERE id = ?").get(task.id) as { status: string }).status;
    const said = (db.query("SELECT content FROM task_comments WHERE task_id = ?").all(task.id) as { content: string }[]).map((c) => c.content).join("\n");
    return { code: resp.status, status, said, realigns };
  }

  test.skipIf(process.platform === "win32")("queue on: enters review with the note, without the realign", async () => {
    const r = await deliver(async () => "on");
    expect(r.code).toBe(200);
    expect(r.status).toBe("review");
    expect(r.said).toContain(QUEUE_DELEGATED_NOTE);
    expect(r.realigns).toBe(0);
  }, 30_000);

  test.skipIf(process.platform === "win32")("queue off: bounces and realigns as before", async () => {
    const r = await deliver(async () => "off");
    expect(r.code).toBe(409);
    expect(r.status).toBe("in_progress");
    expect(r.realigns).toBe(1);
  }, 30_000);

  test.skipIf(process.platform === "win32")("a queue reader that fails bounces (fail closed)", async () => {
    const r = await deliver(async () => { throw new Error("GitHub down"); });
    expect(r.code).toBe(409);
    expect(r.realigns).toBe(1);
  }, 30_000);

  test.skipIf(process.platform === "win32")("queue on but the CI reader never started: bounces", async () => {
    const r = await deliver(async () => "on", { ...ciNotMeasured(E2E_CI_CHECK, "gh missing"), spawnError: "ENOENT: gh" });
    expect(r.code).toBe(409);
  }, 30_000);
});
