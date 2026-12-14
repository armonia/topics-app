/**
 * A person's rejection (the interface) writes the human author, so
 * `pendingHumanReopen` finds it after a restart. Since 2026-12-14 a rejection
 * WITHOUT the interface marker (an MCP tool, a script) is signed by an agent
 * (`requestSigner`): it must not read as Attilio's decision.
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
  { name: "an unmarked caller", headers: {}, author: "agent", origin: "api", pending: false },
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
  const pending = createTaskService(db).pendingHumanReopen({ taskId: t.id });
  expect(pending?.text ?? null).toBe(c.pending ? "rifai la parte due" : null);
});
