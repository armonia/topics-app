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
/**
 * `committed: true` only when a reorder commit actually landed on the branch:
 * the caller must count the branch's commits again after that, the same way
 * it does after any other realign merge (`onRealigned`), or a commit it just
 * added itself goes uncounted on one side of the foreign-commits gate.
 */
export async function repairManifestOrder(opts: {
  show: () => Promise<{ code: number; stdout: string }>;
  withWorktree: (run: (cwd: string) => Promise<void>) => Promise<void>;
  regenerate: (cwd: string) => Promise<{ code: number; stdout?: string; stderr?: string }>;
  commit: (cwd: string) => Promise<{ code: number }>;
  restore: (cwd: string) => Promise<unknown>;
  log: (message: string) => void;
}): Promise<{ committed: boolean }> {
  const shown = await opts.show();
  if (shown.code !== 0 || !manifestOutOfOrder(shown.stdout)) return { committed: false };
  let committed = false;
  await opts.withWorktree(async (cwd) => {
    const gen = await opts.regenerate(cwd);
    if (gen.code !== 0) {
      opts.log(`[automerge] manifest delle migration non rigenerato in ${cwd}: ${(gen.stderr || gen.stdout || "").trim().slice(-300)}`);
      return;
    }
    if ((await opts.commit(cwd)).code !== 0) {
      await opts.restore(cwd);
      opts.log(`[automerge] manifest delle migration riordinato ma non committato in ${cwd}: ripristinato`);
      return;
    }
    committed = true;
  });
  return { committed };
}
