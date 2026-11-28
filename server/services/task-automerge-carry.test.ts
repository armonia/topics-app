/**
 * Landing in a LIVE checkout that holds uncommitted work (card 31697680: an
 * agent's home with 5 staged files was refused twice and unblocked by a hand
 * stash, a ref shared by every worktree). The merge is built in an isolated
 * worktree and the live folder only fast-forwards to it; the live work is
 * photographed under `refs/topics/land-carry/` first. Real git.
 *
 * @covers LOSSLESS-06
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneLandCarryRefs, restoreLiveFiles } from "./land-carry";
import type { LandViaPrResult } from "./land-via-pull-request";
import { createTaskAutoMerge } from "./task-automerge";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (args: string[], cwd?: string) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: ENV });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const runGit = async (cwd: string, args: string[], opts?: { env?: Record<string, string> }) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...ENV, ...opts?.env } });
  return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};
const lines = (...l: string[]) => `${l.join("\n")}\n`;
const commitAll = (cwd: string, msg: string) => {
  sh(["add", "."], cwd);
  sh(["commit", "-q", "-m", msg], cwd);
};

const SHARED_BASE = lines("one", "two", "three", "four", "five", "six", "seven");

let root: string, repo: string, scratch: string;
const savedEnv = { wt: process.env.TOPICS_WORKTREES_DIR, home: process.env.TOPICS_HOME };

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "amc-")));
  scratch = join(root, "wt");
  mkdirSync(scratch);
  // The throwaway checkouts of the land live under the worktree root: keep it in the temp folder.
  process.env.TOPICS_WORKTREES_DIR = scratch;
  process.env.TOPICS_HOME = join(root, "home");
});
afterAll(() => {
  if (savedEnv.wt === undefined) delete process.env.TOPICS_WORKTREES_DIR; else process.env.TOPICS_WORKTREES_DIR = savedEnv.wt;
  if (savedEnv.home === undefined) delete process.env.TOPICS_HOME; else process.env.TOPICS_HOME = savedEnv.home;
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
beforeEach(() => {
  repo = join(root, `r${++n}`);
  sh(["init", "-q", "-b", "main", repo]);
  sh(["config", "user.name", "t"], repo);
  sh(["config", "user.email", "t@t"], repo);
  for (const f of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]) writeFileSync(join(repo, f), `${f} base\n`);
  writeFileSync(join(repo, "shared.txt"), SHARED_BASE);
  commitAll(repo, "base");
  // The card branch: a new file plus an edit of the FIRST line of shared.txt.
  sh(["switch", "-q", "-c", "topics/card"], repo);
  writeFileSync(join(repo, "card.txt"), "card work\n");
  writeFileSync(join(repo, "shared.txt"), SHARED_BASE.replace("one", "ONE by card"));
  commitAll(repo, "card work");
  sh(["switch", "-q", "main"], repo);
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

const make = () => createTaskAutoMerge({
  resolveTaskMerge: () => ({ repoPath: repo, branch: "topics/card", defaultBranch: "main" }) as never,
  runGit,
});
const stashList = () => sh(["stash", "list"], repo);
const carryRefs = () => sh(["for-each-ref", "--format=%(refname)", "refs/topics/land-carry/"], repo).split("\n").filter(Boolean);
const staged = () => sh(["diff", "--cached", "--name-only"], repo).split("\n").filter(Boolean).sort();

describe("land into a live checkout with uncommitted work", () => {
  test("files staged that the merge does not touch → landed, still staged with their content, photo in a ref, stash untouched", async () => {
    const files = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"];
    for (const f of files) writeFileSync(join(repo, f), `${f} staged work\n`);
    sh(["add", ...files], repo);
    const stashBefore = stashList();
    const res = await make().tryMerge("t1", "x");
    expect(res.status).toBe("merged");
    // main advanced with the card, and the merge commit carries ONLY the card.
    expect(readFileSync(join(repo, "card.txt"), "utf8")).toBe("card work\n");
    expect(sh(["diff", "--name-only", "HEAD^1", "HEAD"], repo).split("\n").sort()).toEqual(["card.txt", "shared.txt"]);
    // The staged work stays staged, byte for byte.
    expect(staged()).toEqual(files);
    for (const f of files) expect(readFileSync(join(repo, f), "utf8")).toBe(`${f} staged work\n`);
    // The photo holds that work, and the shared stash did not move.
    const refs = carryRefs();
    expect(refs.length).toBe(1);
    expect(refs[0]).toMatch(/^refs\/topics\/land-carry\/t1-\d+$/);
    expect(sh(["show", `${refs[0]}:a.txt`], repo)).toBe("a.txt staged work");
    expect(stashList()).toBe(stashBefore);
  });

  test("unstaged edit the merge does not touch → landed, edit intact, out of the merge commit", async () => {
    writeFileSync(join(repo, "a.txt"), "unrelated edit\n");
    const stashBefore = stashList();
    const res = await make().tryMerge("t1", "x");
    expect(res.status).toBe("merged");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("unrelated edit\n");
    expect(sh(["diff", "--name-only", "HEAD^1", "HEAD"], repo)).not.toContain("a.txt");
    expect(stashList()).toBe(stashBefore);
  });

  test("unstaged edit on a file the merge changes, mergeable → landed with both changes", async () => {
    // The card changed line 1; the live edit changes line 7.
    writeFileSync(join(repo, "shared.txt"), SHARED_BASE.replace("seven", "SEVEN live"));
    const stashBefore = stashList();
    const res = await make().tryMerge("t1", "x");
    expect(res.status).toBe("merged");
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe(lines("ONE by card", "two", "three", "four", "five", "six", "SEVEN live"));
    // The committed copy is the card's, the live edit stays uncommitted.
    expect(sh(["show", "HEAD:shared.txt"], repo)).toContain("ONE by card");
    expect(sh(["show", "HEAD:shared.txt"], repo)).not.toContain("SEVEN live");
    expect(sh(["status", "--porcelain", "--untracked-files=no"], repo)).toBe("M shared.txt");
    expect(stashList()).toBe(stashBefore);
  });

  test("staged edit on a file the merge changes, mergeable → landed, merged copy kept staged", async () => {
    writeFileSync(join(repo, "shared.txt"), SHARED_BASE.replace("seven", "SEVEN staged"));
    sh(["add", "shared.txt"], repo);
    const res = await make().tryMerge("t1", "x");
    expect(res.status).toBe("merged");
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe(lines("ONE by card", "two", "three", "four", "five", "six", "SEVEN staged"));
    expect(staged()).toEqual(["shared.txt"]);
  });

  test("file staged and then edited again, on a file the merge changes → dirty-overlap, index and working copy untouched", async () => {
    const inIndex = SHARED_BASE.replace("seven", "SEVEN staged");
    const inTree = inIndex.replace("five", "FIVE edited after staging");
    writeFileSync(join(repo, "shared.txt"), inIndex);
    sh(["add", "shared.txt"], repo);
    writeFileSync(join(repo, "shared.txt"), inTree);
    const headBefore = sh(["rev-parse", "HEAD"], repo);
    const res = await make().tryMerge("t1", "x");
    expect(res.status).toBe("skipped");
    if (res.status === "skipped") expect(res.code).toBe("dirty-overlap");
    expect(sh(["rev-parse", "HEAD"], repo)).toBe(headBefore);
    expect(sh(["show", ":shared.txt"], repo)).toBe(inIndex.trim());
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe(inTree);
  });

  test("edit on the same line the card changed → dirty-overlap, live file as before, photo holds it, never 'conflict'", async () => {
    const mine = SHARED_BASE.replace("one", "ONE by me");
    writeFileSync(join(repo, "shared.txt"), mine);
    const headBefore = sh(["rev-parse", "HEAD"], repo);
    const stashBefore = stashList();
    const res = await make().tryMerge("t1", "x");
    expect(res.status).toBe("skipped");
    if (res.status === "skipped") {
      expect(res.code).toBe("dirty-overlap");
      expect(res.reason).toContain("shared.txt");
      expect(res.reason).toMatch(/refs\/topics\/land-carry\/t1-\d+/);
    }
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe(mine);
    expect(sh(["rev-parse", "HEAD"], repo)).toBe(headBefore);
    const refs = carryRefs();
    expect(refs.length).toBe(1);
    expect(sh(["show", `${refs[0]}:shared.txt`], repo)).toBe(mine.trim());
    expect(stashList()).toBe(stashBefore);
  });

  test("untracked file where the card adds one → untracked-collision naming the file, never 'conflict'", async () => {
    writeFileSync(join(repo, "card.txt"), "mine, not tracked\n");
    const headBefore = sh(["rev-parse", "HEAD"], repo);
    const stashBefore = stashList();
    const res = await make().tryMerge("t1", "x");
    expect(res.status).toBe("skipped");
    if (res.status === "skipped") {
      expect(res.code).toBe("untracked-collision");
      expect(res.reason).toContain("card.txt");
    }
    expect(readFileSync(join(repo, "card.txt"), "utf8")).toBe("mine, not tracked\n");
    expect(sh(["rev-parse", "HEAD"], repo)).toBe(headBefore);
    expect(stashList()).toBe(stashBefore);
  });

  test("photos older than 14 days are dropped by the sweep, recent ones stay", async () => {
    const tree = sh(["rev-parse", "HEAD^{tree}"], repo);
    const old = Bun.spawnSync(["git", "commit-tree", tree, "-m", "old"], { cwd: repo, env: { ...ENV, GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" } }).stdout.toString().trim();
    sh(["update-ref", "refs/topics/land-carry/old-1", old], repo);
    sh(["update-ref", "refs/topics/land-carry/new-1", sh(["rev-parse", "HEAD"], repo)], repo);
    const dropped = await pruneLandCarryRefs(runGit, repo, new Date("2020-01-20T00:00:00Z").getTime());
    expect(dropped).toEqual(["refs/topics/land-carry/old-1"]);
    expect(carryRefs()).toEqual(["refs/topics/land-carry/new-1"]);
  });

  test("the throwaway worktree is gone after the land, and no stash exists", async () => {
    writeFileSync(join(repo, "a.txt"), "staged\n");
    sh(["add", "a.txt"], repo);
    await make().tryMerge("t1", "x");
    expect(sh(["worktree", "list", "--porcelain"], repo).split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
    expect(stashList()).toBe("");
  });
});

/**
 * The live-checkout checks run BEFORE the pull request is merged on GitHub: a refusal after it would
 * leave the card's code on origin/main with the land reported as skipped (a retry then finds nothing
 * ahead). The spy stands for GitHub: it merges locally, and counts the calls.
 */
describe("the live checkout is judged before any merge or pull request", () => {
  const withSpy = () => {
    const calls: string[] = [];
    const am = createTaskAutoMerge({
      resolveTaskMerge: () => ({ repoPath: repo, branch: "topics/card", defaultBranch: "main" }) as never,
      runGit,
      landViaPullRequest: async (input): Promise<LandViaPrResult> => {
        calls.push(input.expectedHead);
        sh(["merge", "--no-ff", "--no-verify", "-m", input.mergeMessage, input.expectedHead], input.cwd);
        return { status: "merged", commit: sh(["rev-parse", "HEAD"], input.cwd) };
      },
    });
    return { am, calls };
  };
  const expectRefused = (res: { status: string; code?: string }, code: string, calls: string[], headBefore: string) => {
    expect(res.status).toBe("skipped");
    expect(res.code).toBe(code);
    expect(calls).toEqual([]);
    expect(sh(["rev-parse", "HEAD"], repo)).toBe(headBefore);
  };

  test("untracked file where the card adds one → untracked-collision, the pull request is never merged", async () => {
    writeFileSync(join(repo, "card.txt"), "mine, not tracked\n");
    const headBefore = sh(["rev-parse", "HEAD"], repo);
    const { am, calls } = withSpy();
    expectRefused((await am.tryMerge("t1", "x")) as never, "untracked-collision", calls, headBefore);
  });

  test("file staged and edited again on a file the card changes → dirty-overlap, the pull request is never merged", async () => {
    const inIndex = SHARED_BASE.replace("seven", "SEVEN staged");
    writeFileSync(join(repo, "shared.txt"), inIndex);
    sh(["add", "shared.txt"], repo);
    writeFileSync(join(repo, "shared.txt"), inIndex.replace("five", "FIVE edited after staging"));
    const headBefore = sh(["rev-parse", "HEAD"], repo);
    const { am, calls } = withSpy();
    expectRefused((await am.tryMerge("t1", "x")) as never, "dirty-overlap", calls, headBefore);
  });

  test("edit on the same line the card changed → dirty-overlap, the pull request is never merged", async () => {
    writeFileSync(join(repo, "shared.txt"), SHARED_BASE.replace("one", "ONE by me"));
    const headBefore = sh(["rev-parse", "HEAD"], repo);
    const { am, calls } = withSpy();
    expectRefused((await am.tryMerge("t1", "x")) as never, "dirty-overlap", calls, headBefore);
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe(SHARED_BASE.replace("one", "ONE by me"));
  });

  test("chmod +x on a file the card edits (unstaged) → dirty-overlap, the mode is not dropped, no pull request", async () => {
    chmodSync(join(repo, "shared.txt"), 0o755);
    const headBefore = sh(["rev-parse", "HEAD"], repo);
    const { am, calls } = withSpy();
    expectRefused((await am.tryMerge("t1", "x")) as never, "dirty-overlap", calls, headBefore);
  });

  test("chmod +x on a file the card edits (staged) → dirty-overlap, no pull request", async () => {
    chmodSync(join(repo, "shared.txt"), 0o755);
    sh(["add", "shared.txt"], repo);
    const headBefore = sh(["rev-parse", "HEAD"], repo);
    const { am, calls } = withSpy();
    expectRefused((await am.tryMerge("t1", "x")) as never, "dirty-overlap", calls, headBefore);
  });

  test("a mergeable overlap still goes through the pull request", async () => {
    writeFileSync(join(repo, "shared.txt"), SHARED_BASE.replace("seven", "SEVEN live"));
    const { am, calls } = withSpy();
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("merged");
    expect(calls.length).toBe(1);
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe(lines("ONE by card", "two", "three", "four", "five", "six", "SEVEN live"));
  });
});

describe("restoreLiveFiles", () => {
  test("puts the live text back over HEAD's, but leaves a file someone wrote meanwhile", async () => {
    const live = new Map([["a.txt", "live a\n"], ["b.txt", "live b\n"], ["c.txt", "live c\n"]]);
    // a.txt is at HEAD's version, b.txt holds a newer write, c.txt already holds the live text.
    writeFileSync(join(repo, "b.txt"), "written by someone else\n");
    writeFileSync(join(repo, "c.txt"), "live c\n");
    const skipped = await restoreLiveFiles(runGit, repo, live, new Set());
    expect(skipped).toEqual(["b.txt"]);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("live a\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("written by someone else\n");
    expect(readFileSync(join(repo, "c.txt"), "utf8")).toBe("live c\n");
  });
});
