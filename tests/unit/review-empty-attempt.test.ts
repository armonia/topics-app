/**
 * @covers KANBAN-05
 * review_needs_commit gate on a board with no repo (card 2f09a07b): the attempt's worktree is
 * gone and there is nothing to commit, so the delivery goes to review; anything unlanded or
 * unmeasured is still refused.
 */
import { describe, expect, test } from "bun:test";
import { createTasksRouter } from "../../server/routes/tasks";
import { freshDb, makeCtx, call } from "../../server/routes/tasks-test-support";
import { attemptsLeftNothing, releasedDeliverySafe } from "../../server/boot/released-delivery";

interface Attempt { commit: string | null; files: number | null; worktreeLeft?: boolean; deliveryCommit?: string }

async function patchWithoutRepo(attempt: Attempt) {
  const db = freshDb();
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    taskWorktreeDirtProbe: async () => null,
    taskHasBranchAttempt: () => true,
    taskReleasedDeliverySafe: (taskId: string) => releasedDeliverySafe({
      repoPath: null,
      delivery: null,
      commitIsAncestor: async () => null,
      branchIsMerged: async () => false,
      listWorktrees: async () => null,
      dirtProbe: async () => ({ ok: false, paths: [] }),
      nothingToDeliver: () => attemptsLeftNothing(
        { db, worktreeExists: () => attempt.worktreeLeft === true, localMachineId: () => "local" }, taskId),
    }),
  } as any);
  const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
  db.prepare(`INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, commit_sha, files_changed, created_at)
          VALUES ('att-1', ?, 1, 'wt-gone', 'delivered', ?, ?, datetime('now'))`).run(t.id, attempt.commit, attempt.files);
  if (attempt.deliveryCommit) db.prepare("UPDATE tasks SET delivery_commit = ? WHERE id = ?").run(attempt.deliveryCommit, t.id);
  await call(router, "POST", `/api/sessions/s1/tasks/${t.id}/comments`, { content: "done" });
  return (await call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "s" }))!;
}

describe("board with no repo, released worktree", () => {
  test("0 files changed and no commit: review accepted", async () => {
    const res = await patchWithoutRepo({ commit: null, files: 0 });
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("review");
  });

  for (const [label, attempt] of [
    ["an unlanded attempt commit", { commit: "abc", files: 1 }],
    ["a commit with no net file change", { commit: "abc", files: 0 }],
    ["an unlanded delivery commit", { commit: null, files: 0, deliveryCommit: "abc" }],
    ["an attempt never measured", { commit: null, files: null }],
    ["the worktree still registered", { commit: null, files: 0, worktreeLeft: true }],
  ] as const) {
    test(`${label}: 409 review_needs_commit`, async () => {
      const res = await patchWithoutRepo(attempt);
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("review_needs_commit");
    });
  }
});
