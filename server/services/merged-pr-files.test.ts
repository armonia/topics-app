/**
 * The merged pull request rule beyond the two cleanups, and the pass over the
 * branches already left behind.
 *
 * @covers WORKTREE-09
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createLeftoverBranchSweep } from "./leftover-branches";
import { checkMergedPr } from "./merged-pr-files";
import { squashRepo, type SquashRepo } from "./merged-pr.harness";

describe("merged pull request rule", () => {
  let fx: SquashRepo;
  beforeEach(() => { fx = squashRepo(); });
  afterEach(() => { fx.dispose(); });

  test("a later commit that takes a change back is a differing file, not an absent one", async () => {
    const pr = fx.squashedBranch();
    fx.commitOn(pr.branch, "a.txt", "one\n");
    const verdict = await checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr) });
    expect(verdict).toMatchObject({ state: "differs", files: ["a.txt"] });
  });

  test("main editing other lines of the same file before the squash is not a difference", async () => {
    const pr = fx.squashedOverMovedMain();
    expect((await checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr) })).state).toBe("on-main");
    fx.commitOn(pr.branch, "c.txt", "added after the merge\n");
    expect(await checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr) })).toMatchObject({ state: "differs", files: ["c.txt"] });
  });

  const lines = (first: string, last: string) => `${first}\n2\n3\n4\n5\n6\n7\n${last}\n`;
  const commit = (message: string, files: Record<string, string> = {}) => {
    for (const [file, body] of Object.entries(files)) {
      mkdirSync(dirname(join(fx.repo, file)), { recursive: true });
      writeFileSync(join(fx.repo, file), body);
    }
    fx.git("add", "-A");
    fx.git("-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", message);
    return fx.git("rev-parse", "HEAD");
  };
  /** A branch edits `edited`, main does `onMain`, the branch is squashed, then does `late`. */
  async function lateWorkAfter(seed: Record<string, string>, edited: string, onMain: () => void, late: () => void) {
    commit("seed", seed);
    fx.git("checkout", "-qb", "topics/moved");
    const tip = commit("card", { [edited]: lines("1", "from the card") });
    fx.git("checkout", "-q", "main");
    onMain();
    commit("main moved on");
    fx.git("merge", "-q", "--squash", "topics/moved");
    const pr = { branch: "topics/moved", tip, mergeCommit: commit("card (#5063)") };
    expect((await checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr) })).state).toBe("on-main");
    fx.git("checkout", "-q", pr.branch);
    late();
    commit("card: late");
    fx.git("checkout", "-q", "main");
    return checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr) });
  }

  test("work added after the merge to a file main had renamed is not on main", async () => {
    const verdict = await lateWorkAfter(
      { "c.txt": lines("1", "8") }, "c.txt",
      () => fx.git("mv", "c.txt", "renamed.txt"),
      () => writeFileSync(join(fx.repo, "c.txt"), lines("late", "from the card")),
    );
    expect(verdict).toMatchObject({ state: "differs", files: ["renamed.txt"] });
  });

  test("a file added after the merge in a folder main had moved is not on main", async () => {
    const verdict = await lateWorkAfter(
      { "old/one.txt": lines("1", "8"), "old/two.txt": "two\n" }, "old/one.txt",
      () => fx.git("mv", "old", "new"),
      () => writeFileSync(join(fx.repo, "old", "late.txt"), "late\n"),
    );
    expect(verdict).toMatchObject({ state: "differs" });
    expect(verdict.state === "differs" && verdict.files.some((f) => f.endsWith("late.txt"))).toBe(true);
  });

  // The replayed tree keeps main's version of the file: only the conflict tells.
  test("a file deleted after the merge that main had edited is not on main", async () => {
    const verdict = await lateWorkAfter(
      { "c.txt": lines("1", "8"), "gone.txt": "keep\n" }, "c.txt",
      () => writeFileSync(join(fx.repo, "gone.txt"), "edited on main\n"),
      () => fx.git("rm", "-q", "gone.txt"),
    );
    expect(verdict).toMatchObject({ state: "differs", files: ["gone.txt"] });
  });

  test("a failed lookup, or a merge into another branch, proves nothing", async () => {
    const pr = fx.squashedBranch();
    expect((await checkMergedPr(fx.repo, pr.branch, { lookup: async () => ({ ok: false, error: "rate limit" }) })).state).toBe("unknown");
    expect((await checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr, { intoDefault: false }) })).state).toBe("unknown");
  });

  test("leftover branches: the identical one goes, the differing, held and checked-out ones stay", async () => {
    const pr = fx.squashedBranch();
    fx.git("branch", "topics/held", pr.tip);
    fx.git("branch", "topics/checked-out", pr.tip);
    fx.git("worktree", "add", "-q", join(fx.dir, "wt"), "topics/checked-out");
    fx.git("branch", "topics/patient", pr.tip);
    fx.commitOn("topics/patient", "b.txt", "edited after the merge\n");
    const named: string[][] = [];
    const sweep = createLeftoverBranchSweep({ index: fx.indexOf(pr, [pr.branch, "topics/held", "topics/checked-out", "topics/patient"]), log: () => {} });
    const removed = await sweep([{ repoPath: fx.repo, held: new Set(["topics/held"]), onDiffers: (b, d) => named.push([b, ...d.files]) }]);
    expect(removed).toEqual([pr.branch]);
    expect(fx.branchExists(pr.branch)).toBe(false);
    for (const b of ["topics/held", "topics/checked-out", "topics/patient"]) expect(fx.branchExists(b)).toBe(true);
    expect(named).toEqual([["topics/patient", "b.txt"]]);
    // The tip stays reachable behind the custody ref.
    expect(fx.git("for-each-ref", "--format=%(objectname)", "refs/topics/archive/custody/")).toBe(pr.tip);
  });

  // The first version asked GitHub one branch at a time, 30 per pass, its place kept in memory.
  test("1500 branches without a pull request and 40 differing ones do not keep a fresh sweep from the last", async () => {
    const pr = fx.squashedBranch("topics/zz-last");
    fx.git("checkout", "-qb", "topics/patient", pr.tip);
    fx.git("checkout", "-q", "main");
    fx.commitOn("topics/patient", "b.txt", "edited after the merge\n");
    const differing = Array.from({ length: 40 }, (_, i) => `topics/differs-${i}`);
    const patient = fx.git("rev-parse", "topics/patient");
    for (const b of differing) fx.git("update-ref", `refs/heads/${b}`, patient);
    for (let i = 0; i < 1500; i += 1) writeFileSync(join(fx.repo, ".git", "refs", "heads", "topics", `aaa-${i}`), `${pr.tip}\n`);
    // A new sweep has no memory, as after a restart: one pass is enough.
    const sweep = createLeftoverBranchSweep({ index: fx.indexOf(pr, [...differing, pr.branch]), log: () => {} });
    expect(await sweep([{ repoPath: fx.repo, held: new Set() }])).toEqual([pr.branch]);
    expect(fx.branchExists("topics/aaa-1499")).toBe(true);
  }, 60_000);
});
