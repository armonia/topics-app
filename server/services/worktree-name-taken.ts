/**
 * A generated worktree name must not land on a branch somebody already owns.
 *
 * WHY. `topics/harmonic-hammer` was drawn for a new agent worktree while a
 * finished card (done since 10/11) still named it as its `delivery_branch`.
 * The origin sweep saw a branch of a finished card and deleted it, and GitHub
 * closed the live pull request whose head it was (15/12, PR #3678). The name
 * space (~250k pairs) is small enough to collide with the board's history.
 */
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { runGit } from "../../scripts/lib/git/run-git";
import { readBranchLives } from "./finished-branches-on-origin";
import { generateWorktreeName } from "../utils/worktree-naming";

type Db = { prepare(sql: string): { all(): unknown[] } };

/**
 * Builds a predicate `name -> taken?`. Taken = `topics/<name>` is a branch any
 * card ever named, or exists locally or as an origin tracking ref of the repo.
 * One table read and one async `git for-each-ref`, both up front: the server
 * never blocks on a git spawn (`sync-spawn-scan.test.ts`).
 */
export async function makeNameTaken(db: Db | undefined, repoPath: string): Promise<(name: string) => boolean> {
  let lifeOf: ((b: string) => unknown) | null = null;
  try { if (db) lifeOf = readBranchLives(db); } catch { lifeOf = null; }
  const r = await runGit(repoPath, ["for-each-ref", "--format=%(refname)", "refs/heads/topics/", "refs/remotes/origin/topics/"], { timeoutMs: SPAWN_TIMEOUT.query });
  const refs = new Set(r.code === 0 ? r.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : []);
  return (name) => {
    const branch = `topics/${name}`;
    return (lifeOf !== null && lifeOf(branch) !== null)
      || refs.has(`refs/heads/${branch}`) || refs.has(`refs/remotes/origin/${branch}`);
  };
}

/** A new name for a project's worktree: none of its worktrees' names, no name `makeNameTaken` finds taken. */
export async function freeWorktreeName(db: Db | undefined, repoPath: string | undefined, existing: { has(name: string): boolean }): Promise<string> {
  const taken = repoPath ? await makeNameTaken(db, repoPath) : () => false;
  return generateWorktreeName({ has: (n) => existing.has(n) || taken(n) });
}
