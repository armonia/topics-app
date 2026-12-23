/**
 * The merged pull request rule beyond the two cleanups, and the pass over the
 * branches already left behind.
 *
 * @covers WORKTREE-09
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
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
    const sweep = createLeftoverBranchSweep({ lookup: fx.lookupOf(pr), log: () => {} });
    const removed = await sweep([{ repoPath: fx.repo, held: new Set(["topics/held"]), onDiffers: (b, d) => named.push([b, ...d.files]) }]);
    expect(removed).toEqual([pr.branch]);
    expect(fx.branchExists(pr.branch)).toBe(false);
    for (const b of ["topics/held", "topics/checked-out", "topics/patient"]) expect(fx.branchExists(b)).toBe(true);
    expect(named).toEqual([["topics/patient", "b.txt"]]);
    // The tip stays reachable behind the custody ref.
    expect(fx.git("for-each-ref", "--format=%(objectname)", "refs/topics/archive/custody/")).toBe(pr.tip);
  });
});
