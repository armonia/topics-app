/**
 * Who signs a reject, and whether it comes back to the assigned agent.
 * @covers KANBAN-113
 */
import { test, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { createTaskService, projectIdForPath } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";
const REPO = "/repo"; const PID = projectIdForPath(REPO);
let db: Database;
beforeEach(() => { db = freshDb(); db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT, content TEXT, timestamp TEXT, blocks TEXT)"); });
test("LOOP: assigned agent rejects its own card via board route with its token", async () => {
  const router = createTasksRouter(makeCtx(db, []), null as never, { listProjectDirs: () => [REPO] });
  const t = await (await call(router, "POST", `/api/boards/${PID}/tasks`, { text: "feature" }, { "X-Topics-Action-Origin": "interface" }))!.json();
  db.run("INSERT INTO topics (id, session_key) VALUES ('tp1', 'topic:tp1')");
  db.run("UPDATE tasks SET status = 'review', assigned_topic_id = 'tp1' WHERE id = ?", [t.id]);
  const res = await call(router, "POST", `/api/boards/${PID}/tasks/${t.id}/review`, { decision: "reject", comment: "mi rifiuto da solo" }, { Authorization: "Bearer tok-of-tp1" });
  console.log("status", res!.status, await res!.clone().text());
  const row = db.prepare("SELECT author FROM task_comments WHERE task_id = ? AND content LIKE '%rifiuto%'").get(t.id) as any;
  console.log("author", row?.author, db.prepare("SELECT reopened_actor FROM tasks WHERE id=?").get(t.id));
  // after restart: the assigned session should NOT get its own words back
  expect(createTaskService(db).pendingReopen({ taskId: t.id })).toBeNull();
});
test("LOOP: service-level, plain 'agent' author is the assigned agent", () => {
  const svc = createTaskService(db);
  const t = svc.create({ projectId: PID, text: "f", status: "in_progress" });
  db.run("INSERT INTO topics (id, session_key) VALUES ('tp1', 'topic:tp1')");
  db.run("UPDATE tasks SET assigned_topic_id = 'tp1' WHERE id = ?", [t.id]);
  svc.addComment({ taskId: t.id, author: "agent", content: "rifaccio io" });
  db.run("UPDATE tasks SET reopened_actor = 'agent', reopened_at = ? WHERE id = ?", [new Date().toISOString(), t.id]);
  expect(svc.pendingReopen({ taskId: t.id })).toBeNull();
});
test("LOOP: case variant Agent:tp1", () => {
  const svc = createTaskService(db);
  const t = svc.create({ projectId: PID, text: "f", status: "in_progress" });
  db.run("INSERT INTO topics (id, session_key) VALUES ('tp1', 'topic:tp1')");
  db.run("UPDATE tasks SET assigned_topic_id = 'tp1' WHERE id = ?", [t.id]);
  svc.addComment({ taskId: t.id, author: "agent: tp1", content: "rifaccio io" });
  db.run("UPDATE tasks SET reopened_actor = 'agent', reopened_at = ? WHERE id = ?", [new Date().toISOString(), t.id]);
  expect(svc.pendingReopen({ taskId: t.id })).toBeNull();
});
