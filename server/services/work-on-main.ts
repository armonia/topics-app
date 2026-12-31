/**
 * IS THE WHOLE DELIVERED WORK STILL ON MAIN?  @covers LAND-35
 *
 * Ancestry, a squash and a merged pull request say the work REACHED main; none says it is still there. A revert
 * leaves all three standing, and asking only about the last commit misses a branch of several commits (`e1a69c03c3`,
 * undone by `9a56cf07fb`) or a revert of one part of it. So the question is asked of every file the branch brought,
 * from where it forked: would bringing it into main again give something back?
 *
 * TAKEN BACK IS NOT MOVED ON. Main writing its own new lines over the card's is later work (LAND-05), not an undo;
 * main returning to what it had before the card, in whole or in part, is.
 *
 * Meaningful only after something said the work arrived: on work that never did, the answer is "gone" too.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitStatusFromRepo, filterUniqueSourceFiles, publishedMainRef, publishMainDisabled } from "../../scripts/lib/git/branch-status";
import { integrationBranch } from "../../scripts/lib/git/integration-branch";
import { workBaseOnMain } from "../../scripts/lib/git/change-undone";
import { commitIsIn, defaultRunGit, type GitRunner } from "../../scripts/lib/git/own-commits";

/** Why a land that could not read main closed nothing. */
export const WORK_UNCLEAR = "git non riesce a leggere se il lavoro consegnato è ancora su main"; // allow-italian: reason on the card

/** What the thread is told when the hourly pass finds the delivered work taken back. */
export const workTakenBackNote = (commit: string) =>
  `Il commit consegnato \`${commit.slice(0, 10)}\` è entrato su main e poi è stato annullato o riscritto, in tutto o in parte. La card resta in review.`; // allow-italian: note on the card

/** `unclear` = git could not say: whoever closes a card treats it as not there. */
export type WorkOnMain = "there" | "gone" | "unclear";

/** The conflicts of a `merge-file --diff3` output, each with its three sides. */
function conflicts(merged: string): { ours: string[]; base: string[]; theirs: string[] }[] {
  const out: { ours: string[]; base: string[]; theirs: string[] }[] = [];
  let side: "ours" | "base" | "theirs" | null = null;
  for (const line of merged.split("\n")) {
    if (line === "<<<<<<< ours") { out.push({ ours: [], base: [], theirs: [] }); side = "ours"; }
    else if (side && line === "||||||| base") side = "base";
    else if (side && line === "=======") side = "theirs";
    else if (side && line === ">>>>>>> theirs") side = null;
    else if (side) out.at(-1)![side].push(line);
  }
  return out;
}

/** Main holds only old lines and the card's where they clash, or has a line the card had replaced. */
function takenBack({ ours, base, theirs }: ReturnType<typeof conflicts>[number]): boolean {
  const real = (lines: string[]) => lines.filter((l) => l.trim() !== "");
  const old = new Set(base);
  const work = new Set(theirs);
  return real(ours).every((l) => old.has(l) || work.has(l)) || real(ours).some((l) => old.has(l) && !work.has(l));
}

/** One file of the work, three ways: where it started, the delivery, main. */
async function fileOnMain(
  repoPath: string, path: string, revs: { base: string; tip: string; main: string }, runGit: GitRunner,
): Promise<WorkOnMain> {
  const blob = async (rev: string) => {
    const r = await runGit(repoPath, ["ls-tree", "-z", "--full-tree", rev, "--", `:(top,literal)${path}`]);
    return r.code === 0 ? (r.stdout.split("\t")[0] ?? "") : null;
  };
  const [before, work, now] = [await blob(revs.base), await blob(revs.tip), await blob(revs.main)];
  if (before === null || work === null || now === null) return "unclear";
  if (now === work) return "there";
  // Exactly as before the card, or the card's new file is gone.
  if (now === before) return "gone";
  if (now === "") return "gone";
  const dir = await mkdtemp(join(tmpdir(), "work-on-main-"));
  try {
    const sides = { ours: revs.main, base: revs.base, theirs: revs.tip };
    for (const [name, rev] of Object.entries(sides)) {
      const shown = await runGit(repoPath, ["cat-file", "blob", `${rev}:${path}`]);
      // Absent on a side (a file the card added has no base): an empty one.
      const text = shown.code === 0 ? shown.stdout : "";
      // A binary file has no lines to compare. In the delivery and on main, and neither what it was nor what the
      // card left: somebody updated it since, which is later work.
      if (text.includes("\0")) return work === "" ? "unclear" : "there";
      await writeFile(join(dir, name), text);
    }
    const merge = async (...flags: string[]) => {
      const r = await runGit(repoPath, [
        "merge-file", "-p", ...flags, "-L", "ours", "-L", "base", "-L", "theirs",
        join(dir, "ours"), join(dir, "base"), join(dir, "theirs"),
      ]);
      // The exit code counts the conflicts; 128 and above is a failure.
      return r.code >= 0 && r.code < 128 ? r.stdout : null;
    };
    const kept = await merge("--ours");
    const marked = await merge("--diff3");
    const main = await runGit(repoPath, ["cat-file", "blob", `${revs.main}:${path}`]);
    if (kept === null || marked === null || main.code !== 0) return "unclear";
    // Work that applies cleanly to main is work main does not have.
    if (kept !== main.stdout) return "gone";
    return conflicts(marked).some(takenBack) ? "gone" : "there";
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function workOnMain(
  repoPath: string, tip: string, mainRef: string, runGit: GitRunner = defaultRunGit,
): Promise<WorkOnMain> {
  const base = await workBaseOnMain(repoPath, tip, mainRef, runGit);
  if (!base) return "unclear";
  const listed = await runGit(repoPath, ["diff", "--name-only", "-z", "--no-renames", base, tip]);
  if (listed.code !== 0) return "unclear";
  const changed = listed.stdout.split("\0").filter(Boolean);
  // Generated and lockstep paths differ on every branch: they speak only when they are all the work there is.
  const source = filterUniqueSourceFiles(changed);
  let answer: WorkOnMain = "there";
  for (const path of source.length ? source : changed) {
    const one = await fileOnMain(repoPath, path, { base, tip, main: mainRef }, runGit);
    if (one === "gone") return "gone";
    if (one === "unclear") answer = "unclear";
  }
  return answer;
}

/**
 * The commit reached main and its change, or a part of it, was taken back afterwards (`gone`), or git cannot say
 * whether it is still there (`unclear`). Null = nothing says it was taken back.
 */
export async function takenBackOnMain(runGit: GitRunner, repoPath: string, sha: string, mainRef: string): Promise<"gone" | "unclear" | null> {
  if ((await commitStatusFromRepo(repoPath, sha, mainRef, runGit)) === "reverted") return "gone";
  // A partial revert leaves no "reverted": on a commit main holds, the whole work is asked.
  if ((await commitIsIn(repoPath, sha, mainRef, { runGit })) !== true) return null;
  const work = await workOnMain(repoPath, sha, mainRef, runGit);
  return work === "there" ? null : work;
}

/** False = there is an origin to read and it did not answer: what this checkout holds of main may be old. */
async function refreshPublishedMain(repoPath: string, runGit: GitRunner): Promise<boolean> {
  if (await publishMainDisabled(repoPath, runGit)) return true;
  if ((await runGit(repoPath, ["config", "--get", "remote.origin.url"])).code !== 0) return true;
  const fetched = await runGit(repoPath, ["fetch", "--quiet", "origin", await integrationBranch(repoPath, runGit)]).catch(() => null);
  return fetched?.code === 0;
}

/** The same question of the published main, refreshed first: a squash made on GitHub may not have been read yet. */
export async function workOnPublishedMain(repoPath: string, tip: string, runGit: GitRunner = defaultRunGit): Promise<WorkOnMain> {
  if (!(await refreshPublishedMain(repoPath, runGit))) return "unclear";
  return workOnMain(repoPath, tip, await publishedMainRef(repoPath, runGit), runGit);
}

/**
 * `outside` as the branch questions answer it (null = all on main, undefined = could not tell), with a delivery main
 * took back counted as outside.
 */
export async function outsideOrUndone(
  outside: string | null | undefined, repoPath: string, delivered: string | null,
): Promise<string | null | undefined> {
  if (outside !== null || !delivered) return outside;
  const work = await workOnPublishedMain(repoPath, delivered);
  return work === "there" ? null : work === "gone" ? delivered : undefined;
}
