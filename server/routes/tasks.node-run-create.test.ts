/**
 * A run on a node cannot open a top-level card: the node's database is not the primary's board,
 * so the card would be born where nobody reads it (6 lost rounds on card 6fb9b4dd).
 * @covers BOARD-NODE-CREATE-01
 */
import { describe, expect, test, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTaskService, projectIdForPath } from "../services/tasks";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx, rawCall } from "./tasks-test-support";

describe("create_task from a run on a node", () => {
  let db: Database;
  let router: ReturnType<typeof createTasksRouter>;
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

  beforeEach(() => {
    db = freshDb();
    router = createTasksRouter(makeCtx(db, []));
  });

  /** The mirror card the node made for the run, bound to the session's topic (`top-s1`). */
  function mirrorBoundToSession(): string {
    db.run("INSERT OR IGNORE INTO topics (id, name, session_key, provider, project_path) VALUES ('top-s1', 'topic-one', 's1', 'claude', '/proj/one')");
    const svc = createTaskService(db);
    const card = svc.create({ projectId: projectIdForPath("/proj/one"), text: "Mirror of a primary card", status: "in_progress" });
    db.prepare("UPDATE tasks SET claude_task_id = 'node-run:origin-1', assigned_topic_id = 'top-s1' WHERE id = ?").run(card.id);
    return card.id;
  }

  test("a top-level card is refused with a clear code and nothing is written", async () => {
    mirrorBoundToSession();
    const before = count();
    const res = (await call(router, "POST", "/api/sessions/s1/tasks", { text: "Round on the Mac" }))!;
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("node_run_cannot_create_card");
    expect(body.error).toContain("primary");
    expect(count()).toBe(before);
  });

  test("a step of the run's own card stays local", async () => {
    const mirrorId = mirrorBoundToSession();
    const res = (await call(router, "POST", "/api/sessions/s1/tasks", { text: "Step one", parent_task_id: mirrorId }))!;
    expect(res.status).toBe(201);
  });

  test("on the primary (no mirror bound to the session) the card is created as always", async () => {
    const res = (await call(router, "POST", "/api/sessions/s1/tasks", { text: "Round on the Mac" }))!;
    expect(res.status).toBe(201);
  });

  test("a caller with no session token is refused too, not let through as unproven", async () => {
    mirrorBoundToSession();
    const before = count();
    const res = (await rawCall(router, "POST", "/api/sessions/s1/tasks", { text: "Round on the Mac" }))!;
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("node_run_cannot_create_card");
    expect(count()).toBe(before);
  });

  test("the board route refuses an agent card that names the node run's topic", async () => {
    mirrorBoundToSession();
    const before = count();
    const res = (await rawCall(router, "POST", `/api/boards/${projectIdForPath("/proj/one")}/tasks`, { text: "Round on the Mac", originTopicId: "top-s1", createdBy: "agent:x" }))!;
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("node_run_cannot_create_card");
    expect(count()).toBe(before);
  });
});
