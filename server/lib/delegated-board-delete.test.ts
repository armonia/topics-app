/**
 * The delete a node (resend, run DELETE, revocation) makes of its own old run never sweeps
 * the pull request and the origin branch of the origin card.  @covers KANBAN-NODE-PUSH-01
 */
import { test, expect } from "bun:test";
import { createTasksRouter } from "../routes/tasks";
import { projectIdForPath } from "../services/tasks";
import { freshDb, makeCtx, call } from "../routes/tasks-test-support";
import { createDelegatedBoardDelete } from "./delegated-board-delete";

test("la DELETE della corsa del nodo non chiude la bozza né cancella il ramo su origin", async () => {
  const db = freshDb();
  const repo = "/repo";
  const pid = projectIdForPath(repo);
  const swept: string[] = [];
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    listProjectDirs: () => [repo],
    closeDelivery: async (i) => { swept.push(i.branch); return { pr: { number: 1, url: "u" }, branchDeleted: true, problems: [] }; },
  });
  const t = await (await call(router, "POST", `/api/boards/${pid}/tasks`, { text: "run" }))!.json();
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/yielding-guild' WHERE id = ?").run(t.id);

  const resp = await createDelegatedBoardDelete(router)(pid, t.id);
  expect(resp?.ok).toBe(true);
  await new Promise((r) => setTimeout(r, 20));

  expect((db.prepare("SELECT archived FROM tasks WHERE id = ?").get(t.id) as { archived: number }).archived).toBe(1);
  expect(swept).toEqual([]);
});
