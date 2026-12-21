/**
 * @covers KANBAN-05
 * review_needs_commit gate, end to end through the PATCH route with real git: a card whose
 * worktree was released and whose branch is already in main goes to review.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../setup/bun-test-preload";
import { createTasksRouter } from "../../server/routes/tasks";
import { freshDb, makeCtx, call } from "../../server/routes/tasks-test-support";
import { branchInMain, releasedDeliverySafe } from "../../server/boot/released-delivery";

const git = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
};

async function patchToReview(repo: string, branch: string) {
  const db = freshDb();
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    taskWorktreeDirtProbe: async () => null,
    taskHasBranchAttempt: () => true,
    taskReleasedDeliverySafe: () => releasedDeliverySafe({
      repoPath: repo,
      delivery: { commit: null, branch },
      commitIsAncestor: async () => null,
      branchIsMerged: (b) => branchInMain(repo, b),
      listWorktrees: async () => [],
      dirtProbe: async () => ({ ok: true, paths: [] }),
    }),
  } as any);
  const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
  await call(router, "POST", `/api/sessions/s1/tasks/${t.id}/comments`, { content: "done" });
  return (await call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "s" }))!;
}

describe("released worktree, branch already in main", () => {
  test("branch behind main: review accepted; branch with own commits: 409 review_needs_commit", async () => {
    const repo = mkdtempSync(join(tmpdir(), "rel-"));
    try {
      git(repo, "init", "-q", "-b", "main");
      git(repo, "commit", "-q", "--allow-empty", "-m", "a");
      git(repo, "branch", "topics/card");
      git(repo, "branch", "topics/other");
      git(repo, "commit", "-q", "--allow-empty", "-m", "b");
      git(repo, "checkout", "-q", "topics/other");
      writeFileSync(join(repo, "f.txt"), "own"); git(repo, "add", "f.txt"); git(repo, "commit", "-q", "-m", "own work");
      git(repo, "checkout", "-q", "main");
      expect((await patchToReview(repo, "topics/card")).status).toBe(200);
      const res = await patchToReview(repo, "topics/other");
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("review_needs_commit");
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });
});
