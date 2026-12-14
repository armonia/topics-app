/**
 * Who signs a move on the person's board route. On 2026-12-14 a scheduled
 * check reopened three done cards over loopback in 166 ms, and the rows said
 * reopened_by=user, reopened_actor=human. Only the interface (its marker, no
 * agent credential) signs as the person; everything else is an agent.
 */
import { test, expect, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { projectIdForPath } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

const REPO = "/repo";
const PID = projectIdForPath(REPO);
const INTERFACE = { "X-Topics-Action-Origin": "interface" };
let db: Database;

beforeEach(() => {
  db = freshDb();
  db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT, content TEXT, timestamp TEXT, blocks TEXT)");
});

async function reopenDone(headers: Record<string, string>) {
  const router = createTasksRouter(makeCtx(db, []), undefined, { listProjectDirs: () => [REPO] });
  const t = await (await call(router, "POST", `/api/boards/${PID}/tasks`, { text: "feature" }))!.json();
  db.run("UPDATE tasks SET status = 'done', done_actor = 'system', completed_at = '2026-12-13T00:00:00Z' WHERE id = ?", [t.id]);
  const res = await call(router, "PATCH", `/api/boards/${PID}/tasks/${t.id}`, { status: "todo" }, headers);
  expect(res!.status).toBe(200);
  const row = db.prepare("SELECT reopened_by, reopened_actor FROM tasks WHERE id = ?").get(t.id) as { reopened_by: string; reopened_actor: string };
  const status = db.prepare("SELECT author FROM task_comments WHERE task_id = ? AND kind = 'status' ORDER BY created_at DESC LIMIT 1").get(t.id) as { author: string };
  return { row, statusAuthor: status.author, router, id: t.id };
}

test("the interface (Attilio's app) reopens as the person", async () => {
  const { row, statusAuthor } = await reopenDone(INTERFACE);
  expect(row).toEqual({ reopened_by: "user", reopened_actor: "human" });
  expect(statusAuthor).toBe("user");
});

test("an unmarked loopback caller reopens as an agent", async () => {
  const { row, statusAuthor } = await reopenDone({});
  expect(row).toEqual({ reopened_by: "agent", reopened_actor: "agent" });
  expect(statusAuthor).toBe("agent");
});

test("the interface marker with an agent token is still an agent", async () => {
  const { row } = await reopenDone({ ...INTERFACE, "x-agent-token": "abc" });
  expect(row).toEqual({ reopened_by: "agent", reopened_actor: "agent" });
});

test("comments: interface writes the person's row, an unmarked caller an agent's", async () => {
  const { router, id } = await reopenDone(INTERFACE);
  await call(router, "POST", `/api/boards/${PID}/tasks/${id}/comments`, { content: "dal Mac" }, INTERFACE);
  await call(router, "POST", `/api/boards/${PID}/tasks/${id}/comments`, { content: "da uno script" }, {});
  const author = (content: string) => (db.prepare("SELECT author FROM task_comments WHERE task_id = ? AND content = ?").get(id, content) as { author: string }).author;
  expect(author("dal Mac")).toBe("user");
  expect(author("da uno script")).toBe("agent");
});
