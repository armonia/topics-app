/**
 * A person's rejection (the interface) writes the human author, so
 * `pendingReopen` finds it after a restart. Since 2026-12-14 a rejection
 * WITHOUT the interface marker (an MCP tool, a script) is signed by an agent
 * (`resolveRequestSigner`): it must not read as Attilio's decision.
 *
 * @covers KANBAN-113
 */
import { test, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { createTaskService, projectIdForPath } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

const REPO = "/repo";
const PID = projectIdForPath(REPO);
let db: Database;

beforeEach(() => {
  db = freshDb();
  db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT, content TEXT, timestamp TEXT, blocks TEXT)");
});

for (const c of [
  { name: "the interface", headers: { "X-Topics-Action-Origin": "interface" }, author: "user", origin: "interface", pending: true },
  { name: "an unmarked caller", headers: {}, author: "agent:unknown", origin: "api", pending: true },
] as const) test(`a reject from ${c.name} is signed ${c.author}`, async () => {
  const router = createTasksRouter(makeCtx(db, []), undefined, { listProjectDirs: () => [REPO] });
  const t = await (await call(router, "POST", `/api/boards/${PID}/tasks`, { text: "feature" }))!.json();
  db.run("INSERT INTO topics (id, session_key) VALUES ('tp1', 'topic:tp1')");
  db.run("UPDATE tasks SET status = 'review', assigned_topic_id = 'tp1' WHERE id = ?", [t.id]);
  const res = await call(router, "POST", `/api/boards/${PID}/tasks/${t.id}/review`, { decision: "reject", comment: "rifai la parte due" }, c.headers as Record<string, string>);
  expect(res!.status).toBe(200);
  const row = db.prepare("SELECT author, origin FROM task_comments WHERE task_id = ? AND content = ?").get(t.id, "rifai la parte due") as { author: string; origin: string };
  expect(row.origin).toBe(c.origin);
  expect(row.author).toBe(c.author);
  const pending = createTaskService(db).pendingReopen({ taskId: t.id });
  expect(pending?.text ?? null).toBe(c.pending ? "rifai la parte due" : null);
});

test("the assigned session's own words never read as a rejection", () => {
  const svc = createTaskService(db);
  const t = svc.create({ projectId: PID, text: "feature", status: "in_progress" });
  db.run("INSERT INTO topics (id, session_key) VALUES ('tp1', 'topic:tp1')");
  db.run("UPDATE tasks SET assigned_topic_id = 'tp1' WHERE id = ?", [t.id]);
  svc.addComment({ taskId: t.id, author: "agent:tp1", content: "rifaccio io" });
  db.run("UPDATE tasks SET reopened_actor = 'agent', reopened_at = ? WHERE id = ?", [new Date().toISOString(), t.id]);
  expect(svc.pendingReopen({ taskId: t.id })).toBeNull();
});

for (const c of [
  { name: "the interface", headers: { "X-Topics-Action-Origin": "interface" }, by: "user" },
  { name: "an unmarked caller", headers: {}, by: "agent:unknown" },
] as const) test(`a step added by ${c.name} under a card in review reopens it signed ${c.by}`, async () => {
  const fake = { onEnterTodo() {}, onLeaveTodo() {}, resume: async () => {} } as never;
  const router = createTasksRouter(makeCtx(db, []), fake, { listProjectDirs: () => [REPO] });
  const root = await (await call(router, "POST", `/api/boards/${PID}/tasks`, { text: "feature" }, { "X-Topics-Action-Origin": "interface" }))!.json();
  db.run("INSERT INTO topics (id, session_key) VALUES ('tp1', 'topic:tp1')");
  db.run("UPDATE tasks SET status = 'review', assigned_topic_id = 'tp1' WHERE id = ?", [root.id]);
  const res = await call(router, "POST", `/api/boards/${PID}/tasks`, { text: "un passo", parentTaskId: root.id }, c.headers as Record<string, string>);
  expect(res!.status).toBe(201);
  const row = db.prepare("SELECT status, reopened_by FROM tasks WHERE id = ?").get(root.id) as { status: string; reopened_by: string };
  expect(row.status).not.toBe("review");
  expect(row.reopened_by).toBe(c.by);
});

test("a named agent's rejection (a verifier, a coordinator) reaches the assigned agent", () => {
  const svc = createTaskService(db);
  const t = svc.create({ projectId: PID, text: "feature", status: "in_progress" });
  db.run("INSERT INTO topics (id, session_key) VALUES ('tp1', 'topic:tp1')");
  db.run("UPDATE tasks SET assigned_topic_id = 'tp1' WHERE id = ?", [t.id]);
  svc.addComment({ taskId: t.id, author: "agent:verifier", content: "il test due e' rosso" });
  db.run("UPDATE tasks SET reopened_actor = 'agent', reopened_at = ? WHERE id = ?", [new Date().toISOString(), t.id]);
  expect(svc.pendingReopen({ taskId: t.id })?.text ?? null).toBe("il test due e' rosso");
});
