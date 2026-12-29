import { worktreeDirtProbe } from "./task-automerge";
import { branchAheadOfMain } from "./own-branch";

export interface LiveWorktreeReading { dirty: boolean | null; branch: string | null }

/**
 * What a resume that leaves for another machine would leave behind. `dirty` is
 * `null` whenever the probe could not look (no `.git`, a broken gitdir, a git
 * that fails): "could not ask" is not "clean", and the card then stays here.
 * The branch is read only from a folder the probe could look at, never through
 * a parent repository.
 */
export async function probeLiveWorktreeAt(
  absPath: string,
  dirtProbe: typeof worktreeDirtProbe = worktreeDirtProbe,
  branchOf: (root: string) => Promise<string | null> = branchAheadOfMain,
): Promise<LiveWorktreeReading> {
  let probe: Awaited<ReturnType<typeof worktreeDirtProbe>> | null = null;
  try { probe = await dirtProbe(absPath); } catch { /* unmeasurable */ }
  if (!probe?.ok) return { dirty: null, branch: null };
  return { dirty: probe.paths.length > 0, branch: await branchOf(absPath) };
}
