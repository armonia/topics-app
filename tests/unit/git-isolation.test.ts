/**
 * @covers GITISO-01
 */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { photographWork } from "../../server/services/land-carry";
import { withWorktreeIndex } from "../../server/services/turn-checkpoints";
import { commitWorktreeResidue } from "../../server/services/worktree-residue";
import { worktreeDirtProbe } from "../../server/services/task-automerge";
import { gitEnv } from "../setup/bun-test-preload";
import { runGit } from "../../server/lib/run-git";

const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", env: gitEnv() });

function fixture() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "git-iso-")));
  g(parent, "init", "-q");
  writeFileSync(join(parent, "a.txt"), "a");
  g(parent, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A");
  g(parent, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const wt = join(parent, "broken");
  mkdirSync(wt);
  writeFileSync(join(wt, "work.txt"), "work");
  writeFileSync(join(parent, "untracked.txt"), "u");
  const objects = () => g(parent, "count-objects", "-v");
  return { parent, wt, before: objects(), objects, lock: () => existsSync(join(parent, ".git", "index.lock")) };
}

describe("git-isolation", () => {
  test("every server runner refuses a worktree without .git and leaves the parent repo untouched", async () => {
    const f = fixture();
    const home = process.env.HOME;
    // The lenient guard (project folders) refuses a repo rooted at home or above it: the parent plays the home.
    process.env.HOME = f.parent;
    try {
      const carry = await photographWork((cwd, args, o) => runGit(cwd, args, { timeoutMs: 30000, ...(o?.env ? { env: o.env } : {}) }), f.wt, "t1");
      expect(carry).toBeNull();
      await expect(withWorktreeIndex(f.wt, async () => 1)).rejects.toThrow();
      const residue = await commitWorktreeResidue(f.wt);
      expect(residue.ok).toBe(false);
      const probe = await worktreeDirtProbe(f.wt);
      expect(probe.ok).toBe(false);
      expect(probe.noGit).toBe(true);
      expect(f.objects()).toBe(f.before);
      expect(f.lock()).toBe(false);
      expect(g(f.parent, "status", "--porcelain")).toContain("?? untracked.txt");
    } finally {
      process.env.HOME = home;
      rmSync(f.parent, { recursive: true, force: true });
    }
  });
});
