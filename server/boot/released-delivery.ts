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
