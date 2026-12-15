/**
 * A generated worktree name must not land on a branch somebody already owns.
 *
 * WHY. `topics/harmonic-hammer` was drawn for a new agent worktree while a
 * finished card (done since 10/11) still named it as its `delivery_branch`.
 * The origin sweep saw a branch of a finished card and deleted it, and GitHub
 * closed the live pull request whose head it was (15/12, PR #3678). The name
 * space (~250k pairs) is small enough to collide with the board's history.
 */
import { spawnSync } from "node:child_process";
import { readBranchLives } from "./finished-branches-on-origin";
import { generateWorktreeName } from "../utils/worktree-naming";

type Db = { prepare(sql: string): { all(): unknown[] } };

/**
 * Builds a predicate `name -> taken?`. Taken = `topics/<name>` is a branch any
 * card ever named, or exists locally or as an origin tracking ref of the repo.
 * One table read up front; one `git rev-parse` per candidate (a few at most).
 */
export function makeNameTaken(db: Db | undefined, repoPath: string): (name: string) => boolean {
  let lifeOf: ((b: string) => unknown) | null = null;
  try { if (db) lifeOf = readBranchLives(db); } catch { lifeOf = null; }
  return (name) => {
    const branch = `topics/${name}`;
    if (lifeOf && lifeOf(branch) !== null) return true;
    for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
      const r = spawnSync("git", ["-C", repoPath, "rev-parse", "--verify", "--quiet", ref], { timeout: 5000 });
      if (r.status === 0) return true;
    }
    return false;
  };
}

/** A new name for a project's worktree: none of its worktrees' names, no name `makeNameTaken` finds taken. */
export function freeWorktreeName(db: Db | undefined, repoPath: string | undefined, existing: { has(name: string): boolean }): string {
  const taken = repoPath ? makeNameTaken(db, repoPath) : () => false;
  return generateWorktreeName({ has: (n) => existing.has(n) || taken(n) });
}
