/**
 * The delete a node (resend, run DELETE, revocation) makes of its own old run never sweeps
 * the pull request and the origin branch of the origin card.  @covers KANBAN-NODE-PUSH-01
 */
import { test, expect } from "bun:test";
import { createNodesRouter } from "../routes/nodes";
import { createTasksRouter } from "../routes/tasks";
import { projectIdForPath } from "../services/tasks";
import { freshDb, makeCtx, call } from "../routes/tasks-test-support";
import { createDelegatedBoardDelete } from "./delegated-board-delete";

const branch = "topics/delivery";
const originTaskId = "origin-card";
const originUrl = "https://github.com/example/repo.git";

test.each(["resend", "cancel"] as const)("%s archives the old node run without touching its draft or branch", async (action) => {
  const db = freshDb();
  const repo = "/repo";
  const pid = projectIdForPath(repo);
  const ctx = Object.assign(makeCtx(db, []), {
    projectStore: { list: () => [{ id: pid, path: repo }], get: () => null },
  });
  const remote = { draftOpen: true, branchPresent: true };
  const board = createTasksRouter(ctx, undefined, {
    listProjectDirs: () => [repo],
    closeDelivery: async ({ branch: sweptBranch, closePr }) => {
      if (sweptBranch === branch) {
        remote.draftOpen = remote.draftOpen && !closePr;
        remote.branchPresent = false;
      }
      return { pr: { number: 1, url: "https://github.com/example/repo/pull/1" }, branchDeleted: true, problems: [] };
    },
  });
  const nodes = createNodesRouter(ctx, {
    deleteBoardTask: createDelegatedBoardDelete(board),
    runGit: async () => ({ code: 0, stdout: originUrl, stderr: "" }),
  });
  const prior = await (await call(board, "POST", `/api/boards/${pid}/tasks`, { text: "old run" }))!.json();
  db.prepare("UPDATE tasks SET claude_task_id = ?, status = 'review', delivery_branch = ? WHERE id = ?")
    .run(`node-run:${originTaskId}`, branch, prior.id);

  if (action === "resend") {
    const response = await call(nodes, "POST", "/api/nodes/runs", { originTaskId, originUrl, text: "new run", baseBranch: branch });
    expect(response?.status).toBe(201);
    const { runId } = await response!.json();
    expect(runId).not.toBe(prior.id);
    expect(db.query("SELECT archived, base_branch AS baseBranch FROM tasks WHERE id = ?").get(runId))
      .toEqual({ archived: 0, baseBranch: branch });
  } else {
    const response = await call(nodes, "DELETE", `/api/nodes/runs/${prior.id}`);
    expect(response?.status).toBe(200);
  }

  expect(db.query("SELECT archived FROM tasks WHERE id = ?").get(prior.id)).toEqual({ archived: 1 });
  expect(remote).toEqual({ draftOpen: true, branchPresent: true });
});
