/**
 * The local `git merge` of a land exits non-zero. With unmerged files it is a
 * conflict and names them; without any (a hook refusing, an untracked file, a
 * locked index) it is a skip carrying what git said. Real git.
 *
 * @covers LAND-04
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskAutoMerge, landFallout } from "./task-automerge";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const sh = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const spawnGit = async (cwd: string, args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv() });
  return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};
const commitFile = (cwd: string, file: string, content: string) => {
  writeFileSync(join(cwd, file), content);
  sh(cwd, "add", file);
  sh(cwd, "commit", "-qm", `edit ${file}`);
};

let root: string, repo: string;
const savedWorktrees = process.env.TOPICS_WORKTREES_DIR;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "land-refused-")));
  mkdirSync(join(root, "wt"));
  process.env.TOPICS_WORKTREES_DIR = join(root, "wt");
  repo = join(root, "repo");
  sh(root, "init", "-q", "-b", "main", repo);
  sh(repo, "config", "user.name", "Land Test");
  sh(repo, "config", "user.email", "land-test@example.invalid");
  commitFile(repo, "a.txt", "base\n");
  sh(repo, "switch", "-qc", "topics/card");
  commitFile(repo, "a.txt", "card\n");
  sh(repo, "switch", "-q", "main");
});
afterEach(() => {
  if (savedWorktrees === undefined) delete process.env.TOPICS_WORKTREES_DIR;
  else process.env.TOPICS_WORKTREES_DIR = savedWorktrees;
  rmSync(root, { recursive: true, force: true });
});

/** The test env neutralises `core.hooksPath`; `-c` on the command line wins it back for the land's merge. */
const withHooks = (cwd: string, args: string[]) =>
  spawnGit(cwd, args[0] === "merge" ? ["-c", `core.hooksPath=${join(repo, ".git", "hooks")}`, ...args] : args);

const land = (runGit = withHooks) => createTaskAutoMerge({
  resolveTaskMerge: () => ({ repoPath: repo, branch: "topics/card", defaultBranch: "main" }),
  runGit,
}).tryMerge("t1", "x");

/** A hook that fails the merge commit: git exits 1 with nothing unmerged. */
const refusingHook = () => {
  const hook = join(repo, ".git", "hooks", "pre-merge-commit");
  writeFileSync(hook, "#!/bin/sh\necho 'hook says no: missing changelog' >&2\nexit 1\n");
  chmodSync(hook, 0o755);
};

/** Main gets a clashing commit between the realign check and the merge itself. */
const mainMovesBeforeMerge = async (cwd: string, args: string[]) => {
  if (args[0] === "merge" && args.includes("--no-ff")) commitFile(cwd, "a.txt", "main\n");
  return spawnGit(cwd, args);
};

/** `live` = main is checked out in the repo; otherwise the land builds a throwaway worktree. */
for (const live of [true, false]) {
  describe(`local merge refused, ${live ? "live checkout" : "land worktree"}`, () => {
    beforeEach(() => { if (!live) sh(repo, "switch", "-qc", "dev"); });

    test("no unmerged file → skipped with git's words, main unmoved and clean", async () => {
      refusingHook();
      const before = sh(repo, "rev-parse", "main");
      const res = await land();
      expect(res).toMatchObject({ status: "skipped", code: "merge-failed" });
      if (res.status !== "skipped") return;
      expect(res.reason).toContain("hook says no: missing changelog");
      expect(sh(repo, "rev-parse", "main")).toBe(before);
      expect(existsSync(join(repo, ".git", "MERGE_HEAD"))).toBe(false);
      expect(sh(repo, "status", "--porcelain")).toBe("");
      expect(landFallout("merge-failed")).toMatchObject({ status: "review" });
    });

    test("real conflict → conflict naming the files", async () => {
      const res = await land(mainMovesBeforeMerge);
      expect(res).toEqual({ status: "conflict", branch: "topics/card", mergeConflictFiles: ["a.txt"] });
      if (live) expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("main\n");
    });
  });
}
