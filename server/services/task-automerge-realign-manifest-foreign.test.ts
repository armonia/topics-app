/**
 * The manifest reorder of a hand merge (`repairManifestOrder`) commits a NEW
 * commit on the card's branch, but never used to tell the caller: `ahead` kept
 * the count from before that commit, and the foreign-commits gate compared a
 * stale total against a freshly recounted `mine` (`own-commits.ts` reads the
 * branch now). A card branch with a commit also reachable from another local
 * branch landed WHOLE instead of refused, because the extra own commit from
 * the reorder made `total === mine` look true by accident. With no other
 * local branch the same miscount showed up as a wrong `-1 su N` reason instead
 * of a refusal.
 *
 * @covers LAND-04
 */
import { describe, test, expect, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTaskAutoMerge } from "./task-automerge";
import { slackMs } from "../../tests/helpers/time-slack";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const BRANCH = "topics/card";
const ROUND = "topics/round-1";
const MANIFEST = "scripts/lib/db/migrations-embedded.ts";
const WITH_REAL_GIT = slackMs(30_000);
const sorted = "import a from './migrations/001-a.sql';\nimport c from './migrations/002-c.sql';\nimport b from './migrations/003-b.sql';\n";

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { env: gitEnv(), cwd, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
}

function commit(cwd: string, files: Array<[string, string]>, message: string): string {
  for (const [path, body] of files) {
    mkdirSync(join(cwd, path, ".."), { recursive: true });
    writeFileSync(join(cwd, path), body);
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD").trim();
}

/**
 * The card branch carries two commits: one also reachable from `ROUND` (an
 * earlier node round, foreign by ancestry), and the card's own migration with
 * a version OLDER than main's own crossed migration. Main gets that crossed
 * migration, then a human hand-merges main into the card branch (`merge=union`
 * leaves the manifest out of order).
 */
function repoWithForeignCommitAndHandMerge(): { repo: string; fixSha: string } {
  const repo = mkdtempSync(join(tmpdir(), "land-realign-foreign-"));
  created.push(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgsign", "false");
  commit(repo, [[".gitattributes", `${MANIFEST} merge=union\n`], [MANIFEST, "import a from './migrations/001-a.sql';\n"], ["runtime/db/migrations/001-a.sql", "-- a\n"]], "root");

  git(repo, "switch", "-q", "-c", BRANCH);
  const fixSha = commit(repo, [["src/fix.ts", "export const fixed = true;\n"]], "A: the fix");
  git(repo, "branch", ROUND, fixSha);
  commit(repo, [["runtime/db/migrations/003-b.sql", "-- b\n"], [MANIFEST, "import a from './migrations/001-a.sql';\nimport b from './migrations/003-b.sql';\n"]], "card migration 003");

  git(repo, "switch", "-q", "main");
  commit(repo, [["runtime/db/migrations/002-c.sql", "-- c\n"], [MANIFEST, "import a from './migrations/001-a.sql';\nimport c from './migrations/002-c.sql';\n"]], "main migration 002");

  git(repo, "switch", "-q", BRANCH);
  git(repo, "merge", "--no-edit", "-q", "main");
  // merge=union appended main's line after the card's own: out of order.
  expect(readFileSync(join(repo, MANIFEST), "utf8")).not.toBe(sorted);
  git(repo, "switch", "-q", "main");
  return { repo, fixSha };
}

describe("foreign-commits gate after a hand merge repairs the manifest order", () => {
  test("a commit reachable from another local branch is still refused, not merged whole", async () => {
    const { repo, fixSha } = repoWithForeignCommitAndHandMerge();
    const mainBefore = git(repo, "rev-parse", "main").trim();

    const refused = await createTaskAutoMerge({
      resolveTaskMerge: () => ({ repoPath: repo, branch: BRANCH, defaultBranch: "main" }),
      regenerateManifest: async (cwd) => {
        writeFileSync(join(cwd, MANIFEST), sorted);
        return { code: 0, stdout: "", stderr: "" };
      },
    }).tryMerge("t-card", "Card with a node round, crossed migrations merged by hand");

    if (refused.status !== "skipped") throw new Error(`expected skipped, got ${refused.status}`);
    expect(refused.code).toBe("foreign-commits");
    expect(refused.reason).toContain(git(repo, "rev-parse", "--short", fixSha).trim());
    expect(git(repo, "rev-parse", "main").trim()).toBe(mainBefore);
    expect(git(repo, "show", `${BRANCH}:${MANIFEST}`)).toBe(sorted);
  }, WITH_REAL_GIT);

  test("noRealign with no other local branch: refused for the moved tip, not a wrong arithmetic reason", async () => {
    const { repo } = repoWithForeignCommitAndHandMerge();
    git(repo, "branch", "-D", ROUND);
    const pinned = git(repo, "rev-parse", BRANCH).trim();

    const res = await createTaskAutoMerge({
      resolveTaskMerge: () => ({ repoPath: repo, branch: BRANCH, defaultBranch: "main" }),
      regenerateManifest: async (cwd) => {
        writeFileSync(join(cwd, MANIFEST), sorted);
        return { code: 0, stdout: "", stderr: "" };
      },
    }).tryMerge("t-card", "Card measured before a manual realign reordered the manifest", {
      branch: BRANCH, commit: pinned, noRealign: true,
    });

    if (res.status !== "skipped") throw new Error(`expected skipped, got ${res.status}`);
    expect(res.reason).not.toContain("-1 su");
    expect(res.reason.toLowerCase()).toContain("si è mossa");
  }, WITH_REAL_GIT);

  test("the pre-review realign hands the reorder commit to its caller", async () => {
    const { repo } = repoWithForeignCommitAndHandMerge();
    const before = git(repo, "rev-parse", BRANCH).trim();

    const out = await createTaskAutoMerge({
      resolveTaskMerge: () => ({ repoPath: repo, branch: BRANCH, defaultBranch: "main" }),
      regenerateManifest: async (cwd) => {
        writeFileSync(join(cwd, MANIFEST), sorted);
        return { code: 0, stdout: "", stderr: "" };
      },
    }).realign("t-card");

    const after = git(repo, "rev-parse", BRANCH).trim();
    expect(after).not.toBe(before);
    expect(git(repo, "show", `${BRANCH}:${MANIFEST}`)).toBe(sorted);
    if (!out.ok) throw new Error(`expected ok, got ${out.reason}`);
    expect(out.note).toContain("riordinato");
    expect(out.commit).toBe(after);
  }, WITH_REAL_GIT);
});
