/**
 * `update_task` toward review used to hang for as long as a step WITHOUT a poll
 * leg took (the worktree probe, the user's deliver hook). A slow one now answers
 * a fast 409 with `review_step_timeout` and the card stays put, so the agent
 * retries instead of holding the turn.
 * @covers BOARD-POLICY-01
 */
import { test, expect, describe } from "bun:test";
import { createTasksRouter } from "../../server/routes/tasks";
import { freshDb, makeCtx, call } from "../../server/routes/tasks-test-support";

describe("update_task toward review with a slow delivery step", () => {
  test("a worktree probe that never answers is cut off with a fast 409", async () => {
    const db = freshDb();
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => ({ cwd: "/wt/of/the/card", commit: "abc1234" }),
      taskWorktreeDirtProbe: () => new Promise(() => {}),
      stepTimeoutMs: 40,
    } as any);
    const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
    await call(router, "POST", `/api/sessions/s1/tasks/${t.id}/comments`, { content: "done" });
    const started = Date.now();
    const res = (await call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "s" }))!;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("review_step_timeout");
    const after = await (await call(router, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
    expect(after.task.status).not.toBe("review");
  });

  test("a deliver hook that never answers is cut off with a fast 409", async () => {
    const db = freshDb();
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: () => new Promise(() => {}),
      hooks: { run: () => new Promise(() => {}) },
      stepTimeoutMs: 40,
    } as any);
    const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
    await call(router, "POST", `/api/sessions/s1/tasks/${t.id}/comments`, { content: "done" });
    const started = Date.now();
    const res = (await call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "s" }))!;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("review_step_timeout");
  });

  test("the reply is not held by a delivery capture that never finishes", async () => {
    const db = freshDb();
    const router = createTasksRouter(makeCtx(db, []), undefined, { stepTimeoutMs: 40 } as any);
    const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
    const started = Date.now();
    const res = (await call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { priority: 1 }))!;
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
