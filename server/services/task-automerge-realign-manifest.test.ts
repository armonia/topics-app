/**
 * Realign when main is ALREADY in the branch (hand merge with `merge=union`) and the generated migrations
 * manifest came out of order: the realign reorders it on the branch, with or without a live worktree,
 * and when it cannot finish it leaves the live worktree clean and says why.
 *
 * @covers LAND-04
 */
import { describe, test, expect, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTaskAutoMerge, defaultRunGit } from "./task-automerge";
import { slackMs } from "../../tests/helpers/time-slack";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const BRANCH = "topics/ramo-vecchio";
const MANIFEST = "scripts/lib/db/migrations-embedded.ts";
const WITH_REAL_GIT = slackMs(30_000);
const REORDER_SUBJECT = "Reorder the migrations manifest after the merge";
const sorted = "import a from './migrations/001-a.sql';\nimport b from './migrations/002-b.sql';\nimport c from './migrations/003-c.sql';\n";

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { env: gitEnv(), cwd, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
}

function commit(cwd: string, files: Array<[string, string]>, message: string): void {
  for (const [path, body] of files) {
    mkdirSync(join(cwd, path, ".."), { recursive: true });
    writeFileSync(join(cwd, path), body);
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
}

/** Main and the branch each add a migration with crossed versions; main is then merged into the branch by hand. */
function repoWithHandMerge(withLiveWorktree: boolean): { repo: string; wt: string } {
  const repo = mkdtempSync(join(tmpdir(), "land-realign-manifest-"));
  created.push(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgsign", "false");
  commit(repo, [[".gitattributes", `${MANIFEST} merge=union\n`], [MANIFEST, "import a from './migrations/001-a.sql';\n"], ["runtime/db/migrations/001-a.sql", "-- a\n"]], "root");
  git(repo, "switch", "-q", "-c", BRANCH);
  commit(repo, [["runtime/db/migrations/003-c.sql", "-- c\n"], [MANIFEST, "import a from './migrations/001-a.sql';\nimport c from './migrations/003-c.sql';\n"]], "branch");
  git(repo, "switch", "-q", "main");
  commit(repo, [["runtime/db/migrations/002-b.sql", "-- b\n"], [MANIFEST, "import a from './migrations/001-a.sql';\nimport b from './migrations/002-b.sql';\n"]], "main");
  const wt = join(repo, "..", `${BRANCH.replace(/\W/g, "-")}-wt`);
  created.push(wt);
  git(repo, "worktree", "add", "-q", wt, BRANCH);
  git(wt, "config", "user.email", "test@example.com");
  git(wt, "config", "user.name", "Test");
  git(wt, "merge", "--no-edit", "-q", "main");
  expect(readFileSync(join(wt, MANIFEST), "utf8")).toContain("003-c");
  if (!withLiveWorktree) git(repo, "worktree", "remove", "--force", wt);
  return { repo, wt };
}

describe("realign with main already in the branch and the manifest out of order", () => {
  for (const stranded of [false, true]) test(`reorders the manifest (${stranded ? "stranded branch, no worktree" : "live worktree"})`, async () => {
    const { repo } = repoWithHandMerge(!stranded);
    const res = await createTaskAutoMerge({
      resolveTaskMerge: () => ({ repoPath: repo, branch: BRANCH, defaultBranch: "main" }),
      regenerateManifest: async (cwd) => {
        writeFileSync(join(cwd, MANIFEST), sorted);
        return { code: 0, stdout: "", stderr: "" };
      },
    }).realign("t1");
    expect(res.ok).toBe(true);
    expect(git(repo, "show", `${BRANCH}:${MANIFEST}`)).toBe(sorted);
    expect(git(repo, "worktree", "list").trim().split("\n")).toHaveLength(stranded ? 1 : 2);
  }, WITH_REAL_GIT);

  for (const failing of ["regenerate", "commit"] as const) test(`${failing} failing: the live worktree stays clean and the reason is logged`, async () => {
    const { repo, wt } = repoWithHandMerge(true);
    const before = git(wt, "rev-parse", "HEAD").trim();
    const logged: string[] = [];
    const res = await createTaskAutoMerge({
      resolveTaskMerge: () => ({ repoPath: repo, branch: BRANCH, defaultBranch: "main" }),
      log: (m) => logged.push(m),
      // Only the reorder commit fails: every other git call goes through.
      runGit: async (cwd, args, opts) => failing === "commit" && args[0] === "commit" && args.includes(REORDER_SUBJECT)
        ? { code: 1, stdout: "", stderr: "refused" } : defaultRunGit(cwd, args, opts),
      regenerateManifest: async (cwd) => {
        if (failing === "regenerate") return { code: 1, stdout: "", stderr: "boom" };
        writeFileSync(join(cwd, MANIFEST), sorted);
        return { code: 0, stdout: "", stderr: "" };
      },
    }).realign("t1");
    expect(res.ok).toBe(true);
    expect(git(wt, "status", "--porcelain")).toBe("");
    expect(git(wt, "rev-parse", "HEAD").trim()).toBe(before);
    expect(logged.some((l) => l.includes("manifest delle migration"))).toBe(true);
  }, WITH_REAL_GIT);
});
