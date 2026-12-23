/**
 * @covers LAND-23
 * The review route's approve writes the `approved` mark that `lastApprovalAt` reads:
 * the clock that tells a queue removal older than the approval from a newer one.
 */
import { describe, expect, test } from "bun:test";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { lastApprovalAt } from "../services/landing-path";
import { freshDb, makeCtx, call } from "./tasks-test-support";

describe("approve on the review route", () => {
  test("leaves the approval mark, and a card in review has none before it", async () => {
    const db = freshDb();
    db.run("CREATE TABLE IF NOT EXISTS activity_log (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, category TEXT NOT NULL, level TEXT, title TEXT NOT NULL, detail TEXT, entity_type TEXT, entity_id TEXT, actor TEXT, session_key TEXT, metadata TEXT)");
    const svc = createTaskService(db);
    const router = createTasksRouter(makeCtx(db, []));
    const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "cura" }))!.json();
    svc.updateBoardSettings(t.projectId, { dispatchAutoMerge: false });
    db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(t.id);
    expect(lastApprovalAt(db, t.id)).toBeNull();

    const before = new Date().toISOString();
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).toBeLessThan(300);

    const at = lastApprovalAt(db, t.id);
    expect(at).not.toBeNull();
    expect(at! >= before).toBe(true);
  });
});
