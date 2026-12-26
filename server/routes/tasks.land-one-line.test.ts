/**
 * @covers LAND-05
 *
 * Every land attempt wrote its own «Land accodato» (60 copies on card bf70eede):
 * the thread keeps one row, rewritten.
 */
import { describe, expect, test } from "bun:test";
import { createTaskService } from "../services/tasks";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";

describe("land attempts in the thread", () => {
  test("three attempts in a row leave one «Land accodato» row", async () => {
    const db = freshDb();
    let attempts = 0;
    const autoMerge = {
      tryMerge: async () => { attempts++; return { status: "skipped", reason: "dirty checkout" }; },
      buildClient: async () => ({ code: 0, stderr: "" }),
    } as any;
    const dispatcher = { onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {}, resume: async () => {} } as any;
    const router = createTasksRouter(makeCtx(db, []), dispatcher, { autoMerge });
    const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "feature" }))!.json();
    db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(t.id);
    for (let i = 0; i < 3; i++) {
      await call(router, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
      await new Promise((r) => setTimeout(r, 20));
      // Real retries are minutes apart: age the thread past the dedupe window.
      db.run("UPDATE task_comments SET created_at = '2026-01-01T00:00:00.000Z'");
    }
    expect(attempts).toBe(3);
    const queued = createTaskService(db).get(t.id)!.comments.filter((c) => c.content.startsWith("Land accodato"));
    expect(queued).toHaveLength(1);
  });
});
