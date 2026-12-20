/**
 * Discarding one worktree must not drop the registration of any other.
 *
 * @covers RGATE-14
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { discardWorktree } from "./worktree-discard";

const base = realpathSync(mkdtempSync(join(tmpdir(), "worktree-discard-")));
const repo = join(base, "repo");
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { env: gitEnv({}) });
  return { code: r.exitCode ?? 1, out: new TextDecoder().decode(r.stdout).trim() };
};
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("discardWorktree", () => {
  test("drops its own registration and leaves a sibling with a missing folder registered", async () => {
    Bun.spawnSync(["mkdir", "-p", repo]);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "base");
    const mine = join(base, "mine");
    const other = join(base, "other");
    git(repo, "worktree", "add", "-q", "--detach", mine, "main");
    git(repo, "worktree", "add", "-q", "--detach", other, "main");
    rmSync(other, { recursive: true, force: true });
    await discardWorktree(async (cwd, args) => ({ code: git(cwd, ...args).code }), repo, mine);
    const list = git(repo, "worktree", "list", "--porcelain").out;
    expect(existsSync(mine)).toBe(false);
    expect(list).not.toContain(mine);
    expect(list).toContain(other);
  });

  test("drops the registration when the path is reached through a symlink", async () => {
    const repo2 = join(base, "repo2");
    Bun.spawnSync(["mkdir", "-p", repo2]);
    git(repo2, "init", "-q", "-b", "main");
    git(repo2, "commit", "-q", "--allow-empty", "-m", "base");
    const real = join(base, "real-parent");
    Bun.spawnSync(["mkdir", "-p", real]);
    const link = join(base, "link-parent");
    symlinkSync(real, link);
    // Git records the real path; the caller holds the symlinked one.
    git(repo2, "worktree", "add", "-q", "--detach", join(real, "wt"), "main");
    await discardWorktree(async (cwd, args) => ({ code: git(cwd, ...args).code }), repo2, join(link, "wt"));
    expect(git(repo2, "worktree", "list", "--porcelain").out).not.toMatch(/\/wt$/m);
  });
});
