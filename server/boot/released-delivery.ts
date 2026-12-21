import { branchStatusFromRepo, commitIsAncestor } from "../services/branch-status";

// Review gate helper: may a card whose worktree was released after the land go to review?
// Yes only when the delivery is already on main AND every worktree still on that
// branch/commit reads clean (or none is left). Anything unknown answers false.

export interface ReleasedDeliveryDeps {
  repoPath: string | null;
  delivery: { commit: string | null; branch: string | null } | null;
  commitIsAncestor: (commit: string) => Promise<boolean | null>;
  branchIsMerged: (branch: string) => Promise<boolean>;
  listWorktrees: () => Promise<Array<{ path: string; branch?: string | null; head?: string | null }> | null>;
  dirtProbe: (path: string) => Promise<{ ok: boolean; paths: string[] }>;
}

export async function releasedDeliverySafe(deps: ReleasedDeliveryDeps): Promise<boolean> {
  if (!deps.repoPath) return false;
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
