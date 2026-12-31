/**
 * @covers LAND-04
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createTaskAutoMerge, landFallout } from "./task-automerge";
import { landedRefSync } from "../../scripts/lib/git/integration-branch";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { gitEnv } from "../../tests/setup/bun-test-preload";

/**
 * A checkout with `origin/main` and no local `main`: a repo that only merges
 * through pull requests (zenocms, 25/12, card 170399c5). The land answered
 * "branch not found or not comparable with main" while the branch was there,
 * and the approved card went back to review.
 */
function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  return r.stdout.toString().trim();
}

function commit(repo: string, file: string): void {
  writeFileSync(join(repo, file), file);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", file);
}

function identity(repo: string): void {
  git(repo, "config", "user.email", "t@t.t");
  git(repo, "config", "user.name", "t");
}

describe("land in a checkout with only origin/main", () => {
  let root: string;
  let clone: string;
  let bare: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "land-without-local-main-"));
    const seed = join(root, "seed");
    bare = join(root, "origin.git");
    clone = join(root, "clone");
    Bun.spawnSync(["git", "init", "-q", "-b", "main", seed], { env: gitEnv() });
    identity(seed);
    commit(seed, "base.txt");
    Bun.spawnSync(["git", "clone", "-q", "--bare", seed, bare], { env: gitEnv() });
    Bun.spawnSync(["git", "clone", "-q", bare, clone], { env: gitEnv() });
    identity(clone);
    git(clone, "checkout", "-q", "-b", "topics/card");
    commit(clone, "card.txt");
    git(clone, "checkout", "-q", "-b", "work", "origin/main");
    git(clone, "branch", "-q", "-D", "main");
  }, 30_000);

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const land = () => createTaskAutoMerge({
    resolveTaskMerge: () => ({ repoPath: clone, branch: "topics/card", defaultBranch: "main" }),
  }).tryMerge("t1", "card work");

  const localMain = () => git(clone, "branch", "--list", "main");

  test("the card waits for its pull request: no review bounce, no local main, nothing merged", async () => {
    const originTip = git(bare, "rev-parse", "main");
    const res = await land();
    expect(res.status).toBe("skipped");
    if (res.status !== "skipped") return;
    // The waiting code is the one the route leaves the card where it is for.
    expect(res.code).toBe("pull-request-waiting-ci");
    expect(res.reason).toContain("origin/main");
    // This repo has no merge script, so none is named.
    expect(res.reason).not.toContain("unisci-se-verde");
    expect(localMain()).toBe("");
    expect(git(bare, "rev-parse", "main")).toBe(originTip);
    expect(git(clone, "rev-parse", "origin/main")).toBe(originTip);
  });

  test("once the pull request is merged on origin, the land finds nothing left to do", async () => {
    git(clone, "push", "-q", "origin", "topics/card:main");
    const res = await land();
    expect(res.status).toBe("nothing");
    expect(localMain()).toBe("");
    // The confirmation the route asks for must have a ref to read.
    expect(landedRefSync(clone)).toBe("origin/main");
  });

  test("the board never asks GitHub to merge: the repo merges by its own procedure", async () => {
    // `work` sits on origin/main: the repo's merge script reaches main from there.
    mkdirSync(join(clone, "scripts"));
    commit(clone, "scripts/unisci-se-verde.sh");
    git(clone, "push", "-q", "origin", "work:main");
    const originTip = git(bare, "rev-parse", "main");
    let asked = 0;
    const res = await createTaskAutoMerge({
      resolveTaskMerge: () => ({ repoPath: clone, branch: "topics/card", defaultBranch: "main" }),
      landViaPullRequest: async ({ expectedHead }) => {
        asked++;
        return { status: "merged", commit: expectedHead };
      },
    }).tryMerge("t1", "card work");
    expect(asked).toBe(0);
    expect(res.status).toBe("skipped");
    if (res.status !== "skipped") return;
    expect(res.code).toBe("pull-request-waiting-ci");
    expect(res.reason).toContain("scripts/unisci-se-verde.sh");
    expect(git(bare, "rev-parse", "main")).toBe(originTip);
    expect(git(clone, "rev-parse", "origin/main")).toBe(originTip);
    expect(localMain()).toBe("");
  });

  test("a card branch that is really gone is still branch-missing, measured against origin/main", async () => {
    git(clone, "branch", "-q", "-D", "topics/card");
    const res = await land();
    expect(res.status).toBe("skipped");
    if (res.status !== "skipped") return;
    expect(res.code).toBe("branch-missing");
    expect(res.reason).toContain("'origin/main'");
  });

  test("no main anywhere is said as such, not as a missing card branch", async () => {
    git(clone, "remote", "remove", "origin");
    const res = await land();
    expect(res.status).toBe("skipped");
    if (res.status !== "skipped") return;
    expect(res.code).toBe("main-missing");
    expect(landFallout(res.code).status).toBe("review");
  });
});
