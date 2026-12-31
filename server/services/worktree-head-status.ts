/**
 * IS A `reuse` OR `detached` CHECKOUT ALREADY ON MAIN? (change worktree-standard)
 *
 * The sweep used to read every row that is not a `branch` row as merged: those rows were
 * either other tools' checkouts outside the root (kept as foreign) or short-lived
 * ones Topics made. Since the root pass registers orphan folders and the by-hand
 * move brings foreign worktrees into the root, a clean checkout of someone's
 * branch, or a detached HEAD whose commits live nowhere else, was reaped as if it
 * held nothing. This answers the question for real.
 *
 *   folder gone, or no project      -> merged (the removal can only drop the row)
 *   unborn HEAD (git answers, no commit yet) -> merged (there is no commit to lose)
 *   git fails, times out, or is not a repository here (a worktree whose
 *   registration git lost answers 128 "not a git repository") -> unmerged
 *   a row whose HEAD is still on its stored branch -> the branch's own status (squash lands included)
 *   (a checkout adopted on `feat` and later detached, with commits on top, is judged
 *   by its HEAD: the stored branch says nothing about what the folder holds now)
 *   HEAD kept by an archive ref     -> merged (either namespace: the GC's refs or the hook's tags)
 *   otherwise                       -> HEAD is an ancestor of the published main?
 *   git cannot tell                 -> unmerged (whoever could not look keeps)
 */
import { existsSync } from "node:fs";
import type { GitRunner } from "../../scripts/lib/git/own-commits";
import { commitIsIn } from "../../scripts/lib/git/own-commits";
import { branchStatusFromRepo, publishedMainRef } from "../../scripts/lib/git/branch-status";
import { alreadyArchived } from "../../scripts/lib/git/worktree-archive";

export interface HeadStatusRow {
  absPath: string;
  branchName: string | null;
  mode: "branch" | "reuse" | "detached";
}

export async function headStatusOfCheckout(
  row: HeadStatusRow,
  repoPath: string | null | undefined,
  git: GitRunner,
): Promise<"merged" | "unmerged"> {
  if (!repoPath || !existsSync(row.absPath)) return "merged";
  const head = await git(row.absPath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => null);
  // `--verify --quiet` exits 1 with nothing on stdout only when the repository
  // answered and HEAD names no commit yet. Every other failure (128 not a
  // repository, 124 timeout, a spawn error) means nobody looked: keep.
  if (!head) return "unmerged";
  if (head.code === 1 && head.stdout.trim() === "") return "merged";
  const sha = head.code === 0 ? head.stdout.trim() : "";
  if (!sha) return "unmerged";
  if (row.mode !== "detached" && row.branchName && await headIsOnBranch(row.absPath, row.branchName, git)) {
    const s = await branchStatusFromRepo(repoPath, row.branchName).catch(() => "unmerged" as const);
    if (s === "merged") return "merged";
    if (s === "unmerged") return "unmerged";
  }
  if (await alreadyArchived(repoPath, sha, git).catch(() => false)) return "merged";
  const main = await publishedMainRef(repoPath, git);
  return (await commitIsIn(repoPath, sha, main, { runGit: git })) === true ? "merged" : "unmerged";
}

/**
 * HEAD left the row's stored branch (detached, or another branch) for commits
 * that are not on main: the folder is their only copy, whatever the branch says.
 * A merged or deleted branch, or a branch kept by a free-checkout, holds none of them.
 */
export async function headHoldsCommitsOffBranch(
  row: { absPath: string; branchName: string | null },
  repoPath: string,
  git: GitRunner,
): Promise<boolean> {
  if (!row.branchName || !existsSync(row.absPath)) return false;
  if (await headIsOnBranch(row.absPath, row.branchName, git)) return false;
  return (await headStatusOfCheckout({ ...row, mode: "detached" }, repoPath, git)) === "unmerged";
}

/**
 * The OTHER local branch this folder's HEAD sits on, when its tip is not on main.
 * Its commits outlive the folder, because the repository keeps the branch: unlike
 * a detached HEAD they can be pinned and the folder freed. Null when HEAD is on
 * the stored branch, detached, already on main, or when `repoPath` does not hold
 * that branch at that very commit (another repository, or a branch that is gone).
 */
export async function otherBranchOffMain(
  row: { absPath: string; branchName: string | null },
  repoPath: string,
  git: GitRunner,
): Promise<{ branch: string; sha: string } | null> {
  if (!row.branchName || !existsSync(row.absPath)) return null;
  const read = async (cwd: string, args: string[]): Promise<string> => {
    const r = await git(cwd, args).catch(() => null);
    return r?.code === 0 ? r.stdout.trim() : "";
  };
  const ref = await read(row.absPath, ["symbolic-ref", "-q", "HEAD"]);
  if (!ref.startsWith("refs/heads/") || ref === `refs/heads/${row.branchName}`) return null;
  const sha = await read(row.absPath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!sha || sha !== await read(repoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) return null;
  if ((await commitIsIn(repoPath, sha, await publishedMainRef(repoPath, git), { runGit: git })) === true) return null;
  return { branch: ref.slice("refs/heads/".length), sha };
}

/** HEAD in this checkout is the stored branch itself, not a detached or other one. */
export async function headIsOnBranch(absPath: string, branchName: string, git: GitRunner): Promise<boolean> {
  const ref = await git(absPath, ["symbolic-ref", "-q", "HEAD"]).catch(() => null);
  return !!ref && ref.code === 0 && ref.stdout.trim() === `refs/heads/${branchName}`;
}
