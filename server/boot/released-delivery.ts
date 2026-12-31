import type { Database } from "bun:sqlite";
import { branchStatusFromRepo, commitIsAncestor } from "../../scripts/lib/git/branch-status";

// Review gate helper: may a card whose worktree was released after the land go to review?
// Yes only when the delivery is already on main AND every worktree still on that
// branch/commit reads clean (or none is left). Anything unknown answers false.
// A board with no repo has no main to read: there the only yes is a card whose
// branch attempts are recorded as having left nothing (`attemptsLeftNothing`).

export interface ReleasedDeliveryDeps {
  repoPath: string | null;
  delivery: { commit: string | null; branch: string | null } | null;
  commitIsAncestor: (commit: string) => Promise<boolean | null>;
  branchIsMerged: (branch: string) => Promise<boolean>;
  listWorktrees: () => Promise<Array<{ path: string; branch?: string | null; head?: string | null }> | null>;
  dirtProbe: (path: string) => Promise<{ ok: boolean; paths: string[] }>;
  /** Asked only without a repo: did the card's branch attempts leave nothing to deliver? */
  nothingToDeliver?: () => boolean;
}

export async function releasedDeliverySafe(deps: ReleasedDeliveryDeps): Promise<boolean> {
  if (!deps.repoPath) return deps.nothingToDeliver?.() === true;
  const c = deps.delivery?.commit ?? null;
  const b = deps.delivery?.branch ?? null;
  const onMain = (!!c && (await deps.commitIsAncestor(c)) === true) || (!!b && (await deps.branchIsMerged(b)));
  if (!onMain) return false;
  // On main is not enough: a worktree still on that branch may hold uncommitted work.
  const listed = await deps.listWorktrees();
  if (!listed) return false;
  const left = listed.filter((w) => (b && w.branch === b) || (c && w.head === c));
  for (const w of left) {
    const probe = await deps.dirtProbe(w.path);
    if (!probe.ok || probe.paths.length > 0) return false;
  }
  return true;
}

/** Has the card (or had it) an attempt with a branch worktree of its own? */
export function hasBranchAttempt(db: Database, taskId: string): boolean {
  try {
    return !!db.prepare(
      `SELECT 1 FROM task_attempts WHERE task_id = ? AND worktree_id IS NOT NULL LIMIT 1`,
    ).get(taskId);
  } catch {
    return false;
  }
}

export interface EmptyAttemptsDeps {
  db: Database;
  worktreeExists: (worktreeId: string) => boolean;
  localMachineId: () => string | null | undefined;
}

/**
 * True when there is provably nothing to commit: every attempt that had a worktree
 * finished with a measured zero (no own commit, no file changed), its worktree is
 * gone, and the card records no delivery commit or changed file of its own.
 * An unmeasured attempt (NULL) is unknown, not zero. A card on another machine
 * has its round there, so the local attempts say nothing about it.
 */
export function attemptsLeftNothing(deps: EmptyAttemptsDeps, taskId: string): boolean {
  try {
    const task = deps.db.prepare(
      `SELECT delivery_commit AS c, delivery_files_changed AS f, machine_id AS m FROM tasks WHERE id = ?`,
    ).get(taskId) as { c: string | null; f: number | null; m: string | null } | null;
    if (!task || task.c || (task.f ?? 0) > 0) return false;
    if (task.m && task.m !== deps.localMachineId()) return false;
    const attempts = deps.db.prepare(
      `SELECT worktree_id AS w, commit_sha AS c, files_changed AS f FROM task_attempts
        WHERE task_id = ? AND worktree_id IS NOT NULL`,
    ).all(taskId) as Array<{ w: string; c: string | null; f: number | null }>;
    return attempts.length > 0 && attempts.every((a) => a.f === 0 && !a.c && !deps.worktreeExists(a.w));
  } catch {
    return false;
  }
}

/** A commit is in when it is an ancestor of main or of origin/main. */
export async function commitInMain(repo: string, commit: string): Promise<boolean | null> {
  if ((await commitIsAncestor(repo, commit)) === true) return true;
  return commitIsAncestor(repo, commit, "origin/main");
}

/**
 * A branch is in when its tip is an ancestor of main or origin/main (the content verdict
 * can miss a tip equal to main), or when the content verdict says merged.
 */
export async function branchInMain(repo: string, branch: string): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  return (await commitInMain(repo, ref)) === true || (await branchStatusFromRepo(repo, branch)) === "merged";
}
