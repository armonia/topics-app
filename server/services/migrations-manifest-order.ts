/** True when the migration file names in the generated manifest are not in (number, name) order. */
function manifestOutOfOrder(manifest: string): boolean {
  const names = [...manifest.matchAll(/\b\d+-[\w.-]*?\.sql\b/g)].map((m) => m[0]);
  const byVersion = (x: string, y: string) => Number.parseInt(x, 10) - Number.parseInt(y, 10) || (x < y ? -1 : x > y ? 1 : 0);
  const ordered = [...names].sort(byVersion);
  return names.some((n, i) => n !== ordered[i]);
}

/**
 * Main is already in the branch (hand merge with `merge=union`): reorder the manifest and commit it, only
 * when the committed one is out of order. A stranded branch has no live worktree, so the caller's
 * `withWorktree` opens a scratch one and discards it after.
 */
export async function repairManifestOrder(opts: {
  show: () => Promise<{ code: number; stdout: string }>;
  withWorktree: (run: (cwd: string) => Promise<void>) => Promise<void>;
  regenerate: (cwd: string) => Promise<{ code: number }>;
  commit: (cwd: string) => Promise<unknown>;
}): Promise<null> {
  const shown = await opts.show();
  if (shown.code !== 0 || !manifestOutOfOrder(shown.stdout)) return null;
  await opts.withWorktree(async (cwd) => {
    if ((await opts.regenerate(cwd)).code === 0) await opts.commit(cwd);
  });
  return null;
}
