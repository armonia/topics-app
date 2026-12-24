/**
 * The board route behind the "finished on their own" figure: it counts this
 * board's cards of the last 7 days and no other's.
 *
 * @covers KANBAN-AUTONOMY-01
 */
import { expect, test } from "bun:test";
import { createTasksRouter } from "./tasks";
import { projectIdForPath } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

const REPO = "/repo";
const PID = projectIdForPath(REPO);

test("GET autonomy counts the board's finished cards", async () => {
  const db = freshDb();
  const router = createTasksRouter(makeCtx(db, []), undefined, { listProjectDirs: () => [REPO] });
  const t = await (await call(router, "POST", `/api/boards/${PID}/tasks`, { text: "feature" }))!.json();
  db.run("UPDATE tasks SET status = 'done', done_actor = 'system', dispatch_attempts = 1, completed_at = ? WHERE id = ?", [new Date().toISOString(), t.id]);
  db.run("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('s', ?, 'system', 'review→done', 'status', ?)", [t.id, new Date().toISOString()]);
  const res = await call(router, "GET", `/api/boards/${PID}/autonomy`);
  expect(res!.status).toBe(200);
  expect(await res!.json()).toMatchObject({ total: 1, noPerson: 1, alone: 1, unattributed: 0, chat: 0, person: 0 });
});
