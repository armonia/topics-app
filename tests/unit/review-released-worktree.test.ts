/**
 * @covers KANBAN-05
 * review_needs_commit gate: a card whose worktree was released and whose branch is
 * already an ancestor of main must be accepted, with real git.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releasedDeliverySafe } from "../../server/boot/released-delivery";
import { commitIsAncestor } from "../../server/services/branch-status";

const git = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
};

describe("released worktree, branch already in main", () => {
  test("branch at an ancestor of main, no delivery commit recorded → safe", async () => {
    const repo = mkdtempSync(join(tmpdir(), "rel-"));
    try {
      git(repo, "init", "-q", "-b", "main");
      git(repo, "commit", "-q", "--allow-empty", "-m", "a");
      git(repo, "branch", "topics/card");
      git(repo, "commit", "-q", "--allow-empty", "-m", "b");
      const ok = await releasedDeliverySafe({
        repoPath: repo,
        delivery: { commit: null, branch: "topics/card" },
        commitIsAncestor: (c) => commitIsAncestor(repo, c),
        branchIsMerged: async (b) => (await commitIsAncestor(repo, `refs/heads/${b}`)) === true,
        listWorktrees: async () => [],
        dirtProbe: async () => ({ ok: true, paths: [] }),
      });
      expect(ok).toBe(true);
      // A branch with its own commit is not in main.
      git(repo, "checkout", "-q", "-b", "topics/other");
      git(repo, "commit", "-q", "--allow-empty", "-m", "c");
      expect(await commitIsAncestor(repo, "refs/heads/topics/other")).toBe(false);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });
});
