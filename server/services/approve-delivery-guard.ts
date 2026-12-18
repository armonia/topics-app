/**
 * AN APPROVAL CLOSES A CARD ONLY OVER A DELIVERY THAT EXISTS.
 *
 * 18/12, card 09047c0e: a reviewer approved with `POST …/review` and the card
 * closed `done`. Its `delivery_branch` (`topics/fugitive-cricket`) did not
 * exist on origin, its `delivery_commit` was empty, and the work sat on
 * another branch whose PR had been closed unmerged. The land had nothing to
 * carry and closed the card as made: the work was orphaned until someone
 * reopened it by hand.
 *
 * So, before an approve may close or land a card that names a delivery branch:
 * - an empty `delivery_commit` is refused, UNLESS git measured that the branch
 *   holds no code of its own (see `verifiedNoOwnCode`);
 * - a delivered commit already contained in main is fine (the work is on main,
 *   proven by a commit that contains it);
 * - otherwise a delivery branch origin does not have is refused, and so is a
 *   delivered commit contained neither in the branch nor in main.
 *
 * Only a DEFINITE answer refuses: a project with no checkout here, no origin
 * remote, or a git that timed out is "unknown" and does not block (the land
 * behind it still has its own checks). `superseded` and a land a board already
 * witnessed on main never reach this guard.
 */
import { SPAWN_TIMEOUT } from "../lib/bounded-spawn";
import { runGit } from "../lib/run-git";
import { isPlainBranchName } from "./branch-on-origin";
import type { GitRunner } from "./own-commits";

/** `true`/`false` = git answered; `null` = nobody could tell. */
export interface DeliveryFacts {
  branchOnOrigin: boolean | null;
  commitInBranch: boolean | null;
  commitInMain: boolean | null;
}

export type DeliveryProbe = (projectId: string, branch: string, commit: string) => Promise<DeliveryFacts>;

export const DELIVERY_MISSING_CODE = "delivery_missing";
const PREFIX = "consegna mancante";

export interface DeliveryGuardTask {
  projectId: string;
  deliveryBranch?: string | null;
  deliveryCommit?: string | null;
  /** Measured diffstat against main: `0` = measured empty, `null`/absent = not measured. */
  deliveryFilesChanged?: number | null;
  deliveryUncommittedFiles?: number | null;
}

/**
 * An empty `delivery_commit` has two readings, and only one is a missing delivery.
 *
 * A reply-only or measure-only card still runs in a worktree on a branch: the
 * capture reads it, finds no commit of its own and records `commit: null` WITH
 * a measured diffstat of zero files ("verified, nothing of its own"). That card
 * has no code by nature (`hasCodeToLand` is false): it closes as it always did,
 * and its branch is never pushed (`publishDeliveryBranch` skips a branch with
 * nothing beyond main), so asking origin for it would refuse it falsely.
 *
 * An empty commit with NO measure (git could not tell), or with edits still
 * uncommitted in the worktree, proves nothing: that is the missing delivery.
 */
export function verifiedNoOwnCode(task: Pick<DeliveryGuardTask, "deliveryCommit" | "deliveryFilesChanged" | "deliveryUncommittedFiles">): boolean {
  return !task.deliveryCommit?.trim()
    && task.deliveryFilesChanged === 0
    && (task.deliveryUncommittedFiles ?? 0) === 0;
}

/** The refusal text for an approve, or `null` when the delivery holds. */
export async function deliveryMissingReason(task: DeliveryGuardTask, probe: DeliveryProbe): Promise<string | null> {
  const branch = task.deliveryBranch?.trim();
  if (!branch) return null;
  const commit = task.deliveryCommit?.trim();
  if (!commit) {
    if (verifiedNoOwnCode(task)) return null;
    const why = (task.deliveryUncommittedFiles ?? 0) > 0
      ? `il worktree ha ${task.deliveryUncommittedFiles} file non committati`
      : "git non ha misurato che il ramo sia senza codice proprio";
    return `${PREFIX}: la card non ha nessun commit consegnato (delivery_commit vuoto) sul ramo \`${branch}\`, e ${why}`;
  }
  let facts: DeliveryFacts;
  try { facts = await probe(task.projectId, branch, commit); }
  catch (err) {
    console.warn("[review] delivery probe failed for", branch, err);
    return null;
  }
  if (facts.commitInMain === true) return null;
  if (facts.branchOnOrigin === false) return `${PREFIX}: il ramo di consegna \`${branch}\` non esiste su origin`;
  if (facts.commitInBranch === false && facts.commitInMain === false) {
    return `${PREFIX}: il commit consegnato ${commit.slice(0, 12)} non è contenuto né nel ramo \`${branch}\` né in main`;
  }
  return null;
}

const probeGit: GitRunner = (cwd, args) =>
  runGit(cwd, args, { timeoutMs: SPAWN_TIMEOUT.commit, env: { GIT_TERMINAL_PROMPT: "0" } });

/**
 * The real probe: `ls-remote` for the branch (exit 2 = definitely absent),
 * then `merge-base --is-ancestor` of the commit against `origin/main` (or
 * local `main`) and the branch (origin's, else the local one).
 */
export function createGitDeliveryProbe(
  repoPathOf: (projectId: string) => string | null | undefined,
  run: GitRunner = probeGit,
  mainRef = "main",
): DeliveryProbe {
  return async (projectId, branch, commit) => {
    const unknown: DeliveryFacts = { branchOnOrigin: null, commitInBranch: null, commitInMain: null };
    const repo = repoPathOf(projectId);
    if (!repo || !isPlainBranchName(branch) || !/^[0-9a-f]{7,64}$/i.test(commit)) return unknown;
    const remote = await run(repo, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
    const branchOnOrigin = remote.code === 0 ? true : remote.code === 2 ? false : null;
    const known = await run(repo, ["cat-file", "-e", `${commit}^{commit}`]);
    if (known.code !== 0) {
      await run(repo, ["fetch", "--no-tags", "origin", mainRef, ...(branchOnOrigin ? [`refs/heads/${branch}:refs/remotes/origin/${branch}`] : [])]);
    }
    const contains = async (refs: string[]): Promise<boolean | null> => {
      for (const ref of refs) {
        const exists = await run(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
        if (exists.code !== 0) continue;
        const r = await run(repo, ["merge-base", "--is-ancestor", commit, ref]);
        if (r.code === 0) return true;
        if (r.code === 1) return false;
        return null;
      }
      return null;
    };
    const commitInMain = await contains([`refs/remotes/origin/${mainRef}`, `refs/heads/${mainRef}`]);
    const commitInBranch = await contains([`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]);
    return { branchOnOrigin, commitInBranch, commitInMain };
  };
}
