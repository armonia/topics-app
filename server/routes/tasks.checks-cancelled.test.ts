/**
 * A cancelled round leaves nothing behind: its command tree is dead when
 * `cancel` answers, and the card gets no red for it. Through the real route,
 * because the signal has to reach the shell the round spawned.
 *
 * @covers KANBAN-LAND-NODE-QUEUE-02
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";
import { freezableRuns } from "../services/budget-governor";
import type { ChecksGate } from "../services/checks-gate";

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("cancelling a round kills its command before answering, and writes no verdict", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "tasks-checks-cancelled-"));
  try {
    const db = freshDb();
    let gate!: ChecksGate;
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => ({ cwd, commit: "abc1234" }),
      onChecksGate: (g: ChecksGate) => { gate = g; },
    } as Parameters<typeof createTasksRouter>[2]);
    const { id, projectId } = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "delivery" }))!.json();
    db.prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(id);
    await call(router, "POST", `/api/sessions/s1/tasks/${id}/comments`, { content: "done, see demo/" });
    await call(router, "PATCH", `/api/boards/${projectId}/settings`, { reviewChecks: [{ name: "bar", cmd: "sleep 120" }] });

    const leg = call(router, "PATCH", `/api/sessions/s1/tasks/${id}`, { status: "review", summary: "delivery summary", legMs: 20_000 });
    const mine = () => freezableRuns().find((r) => r.taskId === id);
    for (let i = 0; i < 400 && !mine(); i++) await new Promise((r) => setTimeout(r, 25));
    const pid = mine()!.pid;
    expect(alive(pid)).toBe(true);

    await gate.cancel(id);
    expect(alive(pid)).toBe(false);
    expect(mine()).toBeUndefined();
    expect(gate.isRunning(id)).toBe(false);
    await leg;
    const row = db.query("SELECT status, checks_state FROM tasks WHERE id = ?").get(id) as { status: string; checks_state: string | null };
    expect(row.status).toBe("in_progress");
    expect(["pass", "fail", "unknown"]).not.toContain(row.checks_state);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 60_000);

test("the node meter is given the cancel, and the wait on the CI the signal", () => {
  const source = (path: string) => readFileSync(join(import.meta.dir, path), "utf8");
  expect(source("tasks-land.ts")).toContain("cancelGate: (taskId) => late.cancelChecks(taskId)");
  expect(source("tasks-checks-delivery.ts")).toContain("onCiWait, signal: lane.signal })");
  expect(source("../boot/tasks-router.ts")).toContain("stopping: () => reviewChecksStopping() || !!signal?.aborted");
});
