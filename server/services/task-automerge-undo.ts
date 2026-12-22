/**
 * Undoes the realign merge when the land does not go on.
 *
 * The merge may sit in the agent's LIVE worktree, and the gates that decide to
 * undo it run for minutes: the agent can start a rebase, commit or edit there
 * meanwhile. A `reset --hard` then throws that work away, and in the middle of a
 * rebase it makes the next step record the files of the old tree.
 * @covers LAND-32
 */
import { existsSync } from "fs";
import { resolve } from "path";
import type { GitRunResult } from "./task-automerge";

export interface LandMerge {
  cwd: string;
  branch: string;
  defaultBranch: string;
  /** The branch head the merge started from. */
  before: string;
  /** `false` = a throwaway worktree of the land's own: nobody else writes there. */
  live: boolean;
}

/** `null` = the branch is back at `before`; otherwise why the merge was left where it is. */
export async function undoLandMerge(runGit: (cwd: string, args: string[]) => Promise<GitRunResult>, m: LandMerge): Promise<string | null> {
  const git = async (...args: string[]) => {
    const r = await runGit(m.cwd, args);
    return { ok: r.code === 0, out: r.stdout.trim(), err: (r.stderr || r.stdout).trim() };
  };
  if (!m.live) {
    await git("reset", "--hard", m.before);
    return null;
  }
  for (const dir of ["rebase-merge", "rebase-apply"]) {
    const path = await git("rev-parse", "--git-path", dir);
    if (!path.ok || existsSync(resolve(m.cwd, path.out))) return "nel worktree c'è una rebase in corso";
  }
  const ref = await git("symbolic-ref", "-q", "HEAD");
  if (ref.out !== `refs/heads/${m.branch}`) return `il worktree non è più sul ramo '${m.branch}'`;
  // HEAD is still the land's: a merge of main on top of `before` (amended or
  // not), or a commit of main itself when the merge was a fast-forward.
  const [head = "", first, second] = (await git("rev-list", "--parents", "-n", "1", "HEAD")).out.split(" ");
  const onMain = async (sha: string) => (await git("merge-base", "--is-ancestor", sha, m.defaultBranch)).ok;
  const ours = head === m.before || (first === m.before && !!second && await onMain(second)) || await onMain(head);
  if (!ours) return "dopo la fusione sul ramo sono arrivati altri commit";
  // `--keep`, not `--hard`: an uncommitted edit stays, and git refuses when it cannot keep it.
  const reset = await git("reset", "--keep", m.before);
  return reset.ok ? null : `git non può annullarla senza perdere modifiche non committate (${reset.err.slice(-200)})`;
}
