/**
 * WHAT THE GC PINS BEFORE A FOLDER GOES, and what it may not pin.
 *
 * A row names one branch; its folder may sit on another one, or on a detached
 * HEAD. Freeing keeps every branch, so commits on ANOTHER local branch are safe
 * once that tip is under an archive ref too. Commits on a detached HEAD are
 * reached by the folder alone: nothing is pinned and the folder stays.
 */
import { branchExistsInRepo } from "../../scripts/lib/git/branch-status";
import { custodyRefName } from "./branch-custody";
import type { GitRunner } from "../../scripts/lib/git/own-commits";
import { alreadyArchived, archiveBranchRef, writeArchiveRef } from "../../scripts/lib/git/worktree-archive";
import { headHoldsCommitsOffBranch, otherBranchOffMain } from "./worktree-head-status";

type PinRow = { absPath: string; branchName: string | null };

/**
 * The folder holds work its stored branch does not. An archived tip still
 * counts when it sits on another branch: archived is not landed, and the row's
 * own branch being on main says nothing about it.
 */
export async function holdsWorkOffBranch(wt: PinRow, repoPath: string, git: GitRunner): Promise<boolean> {
  return await headHoldsCommitsOffBranch(wt, repoPath, git) || (await otherBranchOffMain(wt, repoPath, git)) !== null;
}

/** Pins the other branch the folder sits on. True when nothing would be lost with the folder. */
async function pinFolderHead(wt: PinRow, repoPath: string, git: GitRunner): Promise<boolean> {
  if (!(await headHoldsCommitsOffBranch(wt, repoPath, git))) return true;
  const other = await otherBranchOffMain(wt, repoPath, git);
  return !!other && writeArchiveRef(repoPath, custodyRefName(other.branch), other.sha, git);
}

/**
 * Before a checkout is freed: the folder's HEAD, then the stored branch under
 * `refs/topics/archive/<name>`. False when a commit would be left without a ref.
 */
export async function pinBeforeFree(wt: PinRow, repoPath: string, name: string, git: GitRunner): Promise<boolean> {
  if (!wt.branchName) return true;
  if (!(await pinFolderHead(wt, repoPath, git))) return false;
  if (!(await branchExistsInRepo(repoPath, wt.branchName))) return true;
  // Already kept by an archive ref, ours or the hook's tag: nothing more to pin.
  const tip = await git(repoPath, ["rev-parse", "--verify", `refs/heads/${wt.branchName}^{commit}`]).catch(() => null);
  if (tip?.code === 0 && await alreadyArchived(repoPath, tip.stdout.trim(), git).catch(() => false)) return true;
  return archiveBranchRef(repoPath, wt.branchName, name);
}

/** The archive of a closed card. With its stored branch gone, the branch the folder sits on is what there is to keep. */
export async function archiveForCard(wt: PinRow, repoPath: string, taskId: string, git: GitRunner): Promise<boolean> {
  if (!wt.branchName) return false;
  if (await branchExistsInRepo(repoPath, wt.branchName)) return archiveBranchRef(repoPath, wt.branchName, taskId);
  return (await otherBranchOffMain(wt, repoPath, git)) !== null && pinFolderHead(wt, repoPath, git);
}

/** The other branch the folder sits on, for the note on the card, and whether the stored one still exists. */
export async function folderBranch(wt: PinRow, repoPath: string, git: GitRunner): Promise<{ branch: string; storedGone: boolean } | null> {
  const other = await otherBranchOffMain(wt, repoPath, git);
  if (!other || !wt.branchName) return null;
  return { branch: other.branch, storedGone: !(await branchExistsInRepo(repoPath, wt.branchName)) };
}
