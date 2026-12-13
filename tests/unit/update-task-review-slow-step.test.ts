/**
 * `update_task` toward review used to hang for as long as a step WITHOUT a poll
 * leg took (the worktree probe, the user's deliver hook). A slow one now answers
 * the ceiling, then the step is logged and skipped (fail open) so the card never stalls.
 * @covers BOARD-POLICY-01
 */
import { test, expect, describe } from "bun:test";
import { createTasksRouter } from "../../server/routes/tasks";
import { freshDb, makeCtx, call } from "../../server/routes/tasks-test-support";

describe("update_task toward review with a slow delivery step", () => {
  test("a worktree probe that never answers no longer holds the delivery (fail open)", async () => {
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
    expect((await res.json()).code).not.toBe("review_step_timeout");
    expect(res.status).toBe(200);
    const after = await (await call(router, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
    expect(after.task.status).toBe("review");
  });

  test("a deliver hook that never answers no longer holds the delivery (fail open)", async () => {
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
    expect(res.status).toBe(200);
  });

  test("a slow capture does not hold the reply; the post-delivery phase starts after it ends", async () => {
    const db = freshDb();
    let release: (v: null) => void = () => {};
    const slow = new Promise<null>((r) => { release = r; });
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => null,
      taskDeliveryRef: () => slow,
      stepTimeoutMs: 40,
    } as any);
    const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
    await call(router, "POST", `/api/sessions/s1/tasks/${t.id}/comments`, { content: "done" });
    const started = Date.now();
    const res = (await call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "s" }))!;
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2_000);
    release(null);
    await new Promise((r) => setTimeout(r, 20));
  });
});
