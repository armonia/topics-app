/**
 * The merged pull request rule beyond the two cleanups, and the pass over the
 * branches already left behind.
 *
 * @covers WORKTREE-09
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { branchContentIsOnMain, branchContentWasOnMain } from "../../scripts/lib/git/branch-status";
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

  test("work added to a file main renamed is a difference, named where the merge has it", async () => {
    const pr = fx.squashedOverRename("old.txt", "new.txt", "old.txt");
    expect((await checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr) })).state).toBe("on-main");
    fx.commitOn(pr.branch, "old.txt", "1\n2\n3\nadded after the merge\n5\n6\n7\nfrom the card\n");
    expect(await checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr) })).toMatchObject({ state: "differs", files: ["new.txt"] });
  });

  test("a file added to a folder main moved is a difference", async () => {
    const pr = fx.squashedOverRename("lib", "core", "lib/shared.txt");
    expect((await checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr) })).state).toBe("on-main");
    fx.commitOn(pr.branch, "lib/late.txt", "added after the merge\n");
    expect(await checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr) })).toMatchObject({ state: "differs", files: ["core/late.txt"] });
  });

  test("a branch behind the merged head (commits added to the pull request elsewhere) holds nothing extra", async () => {
    const pr = fx.squashedOverRename("old.txt", "new.txt", "old.txt");
    // The local ref never saw the last commit of the pull request.
    fx.git("update-ref", `refs/heads/${pr.branch}`, `${pr.tip}^`, pr.tip);
    expect((await checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr) })).state).toBe("on-main");
  });

  test("a later binary edit that conflicts on replay is not read as landed", async () => {
    fx.commitOn("main", "logo.bin", "\0old");
    fx.git("branch", "topics/bin");
    fx.commitOn("topics/bin", "card.txt", "card\n");
    const tip = fx.git("rev-parse", "topics/bin");
    fx.commitOn("main", "logo.bin", "\0main");
    fx.git("merge", "-q", "--squash", "topics/bin");
    fx.git("-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "card (#5063)");
    const pr = { branch: "topics/bin", tip, mergeCommit: fx.git("rev-parse", "HEAD") };
    fx.commitOn(pr.branch, "logo.bin", "\0added after the merge");
    expect(await checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr) })).toMatchObject({ state: "differs", files: ["logo.bin"] });
  });

  test("a failed lookup, or a merge into another branch, proves nothing", async () => {
    const pr = fx.squashedBranch();
    expect((await checkMergedPr(fx.repo, pr.branch, { lookup: async () => ({ ok: false, error: "rate limit" }) })).state).toBe("unknown");
    expect((await checkMergedPr(fx.repo, pr.branch, { lookup: fx.lookupOf(pr, { intoDefault: false }) })).state).toBe("unknown");
  });

  // git reads a pathspec from the current folder, and the paths given back are from the repository root.
  test("a project in a subfolder of the repository still sees the files outside it", async () => {
    fx.commitOn("main", "app/keep.txt", "the project folder\n");
    const project = join(fx.repo, "app");
    const pr = fx.squashedBranch();
    // Main adds a line under the card's: the tip differs, the history still holds the work.
    fx.commitOn("main", "a.txt", "one\nfrom the card\nmore\n");
    expect(await branchContentWasOnMain(project, pr.branch)).toBe(true);
    fx.commitOn(pr.branch, "b.txt", "added after the merge\n");
    expect(await checkMergedPr(project, pr.branch, { lookup: fx.lookupOf(pr) })).toMatchObject({ state: "differs", files: ["b.txt"] });
    expect(await branchContentIsOnMain(project, pr.branch)).toBe(false);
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
    const removed = await sweep([{ repoPath: fx.repo, held: new Set(["topics/held"]), onDiffers: (b, d) => named.push([b, ...d.files]) }], "remove");
    expect(removed.map((r) => r.branch)).toEqual([pr.branch]);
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
    expect((await sweep([{ repoPath: fx.repo, held: new Set() }], "remove")).map((r) => r.branch)).toEqual([pr.branch]);
    expect(fx.branchExists("topics/aaa-1499")).toBe(true);
  }, 60_000);

  test("one pass judges a bounded number of branches, and the next one resumes there, restart or not", async () => {
    const pr = fx.squashedBranch("topics/zz-last");
    fx.git("checkout", "-qb", "topics/patient", pr.tip);
    fx.git("checkout", "-q", "main");
    fx.commitOn("topics/patient", "b.txt", "edited after the merge\n");
    const differing = Array.from({ length: 120 }, (_, i) => `topics/differs-${i}`);
    const patient = fx.git("rev-parse", "topics/patient");
    for (const b of differing) fx.git("update-ref", `refs/heads/${b}`, patient);
    const index = fx.indexOf(pr, [...differing, pr.branch]);
    // A new sweep each time: nothing survives but what the pass wrote down.
    const pass = () => createLeftoverBranchSweep({ index, log: () => {} })([{ repoPath: fx.repo, held: new Set() }], "remove").then((gone) => gone.map((r) => r.branch));
    expect(await pass()).toEqual([]);
    expect(await pass()).toEqual([pr.branch]);
  }, 60_000);
});
