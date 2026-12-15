/**
 * THROWING A WORKTREE AWAY WITHOUT LEAVING HALF OF IT REGISTERED.
 *
 * `git worktree remove --force` deletes the tree IN PLACE and drops the
 * registration only at the end. Killed in between, it leaves a worktree that
 * git still lists with its branch checked out, but with part of its tracked
 * files gone. That is what a shutdown did: `stopReviewChecks` ends the round,
 * the node meter's `finally` starts the remove, and `process.exit` reaps the git
 * group a moment later (`reapBoundedGroups` in `bounded-spawn.ts`). The land
 * then found the branch "live" in that tree and refused it for 196 uncommitted
 * files (card 8e9c2873, twelve check trees out of twenty-four).
 *
 * Here the order is reversed: the tree is moved aside (one rename, atomic on
 * the same volume), the registration is pruned, and only then is the moved copy
 * deleted. A kill at any point leaves either the whole tree registered, a
 * registration pointing to nothing (which `worktree prune` drops and the land
 * skips), or an unregistered leftover that the next discard of the same path
 * removes.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type DiscardGit = (cwd: string, args: string[]) => Promise<{ code: number }>;

export interface DiscardDeps {
  /** How the moved-aside copy is deleted (injectable to simulate a kill mid-way). */
  deleteTree?: (path: string) => Promise<void>;
}

/** What a discard appends to the name of the copy it moves aside. */
export const ASIDE_MARK = ".discarded-";

const deleteTreeDefault = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 3 });

/**
 * Remove the worktree at `path` of `repoPath` so that no interruption leaves it registered and incomplete.
 * `repoPath` null: a leftover no repository is known for (its `.git` file is gone), only the folder goes.
 * The rename is the first thing the call does, synchronously: a caller that checks a lease right before
 * calling cannot be overtaken by an open of the same path.
 */
export async function discardWorktree(git: DiscardGit, repoPath: string | null, path: string, deps: DiscardDeps = {}): Promise<void> {
  const deleteTree = deps.deleteTree ?? deleteTreeDefault;
  const aside = `${path}${ASIDE_MARK}${process.pid}-${Date.now().toString(36)}`;
  let moved = false;
  try {
    renameSync(path, aside);
    moved = true;
  } catch {
    // Missing already, or held open (Windows refuses to rename a directory
    // some process sits in): git's own remove is the fallback.
  }
  if (repoPath !== null) {
    if (!moved) await git(repoPath, ["worktree", "remove", "--force", path]).catch(() => undefined);
    // A `git worktree add` killed by SIGKILL (the deadline, or the reap at
    // process.exit, see TERM_GRACE_MS in bounded-spawn.ts) leaves its
    // registration "locked initializing", which prune skips for ever and which
    // keeps the branch checked out. The path is the caller's own, so its lock goes.
    await git(repoPath, ["worktree", "unlock", path]).catch(() => undefined);
    // Drop only THIS registration: a repo-wide `worktree prune` would also drop the
    // registration of every other worktree whose folder is momentarily missing.
    await dropRegistrationsOf(repoPath, path);
  }
  for (const leftover of asideCopiesOf(path)) await deleteTree(leftover).catch(() => undefined);
}

/** A path compared by what it is on disk: its nearest existing ancestor is resolved, the missing tail kept. */
function canonical(p: string): string {
  let head = resolve(p);
  let tail = "";
  for (;;) {
    try { return join(realpathSync(head), tail); } catch { /* missing: go up */ }
    const up = dirname(head);
    if (up === head) return resolve(p);
    tail = join(basename(head), tail);
    head = up;
  }
}

/** The repository's common git dir (`.git` of a plain repo, the shared dir when the repo is itself a worktree). */
async function commonGitDir(repoPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoPath, "rev-parse", "--git-common-dir"], { timeout: 10_000 });
    const dir = stdout.trim();
    return dir ? resolve(repoPath, dir) : null;
  } catch { return null; }
}

/** Remove the registrations under `<common git dir>/worktrees` that point at `path` while its folder is gone. */
export async function dropRegistrationsOf(repoPath: string, path: string): Promise<void> {
  if (existsSync(path)) return;
  const common = await commonGitDir(repoPath);
  if (!common) return;
  const admin = join(common, "worktrees");
  let names: string[];
  try { names = readdirSync(admin); } catch { return; }
  const wanted = canonical(join(path, ".git"));
  for (const name of names) {
    try {
      const pointer = readFileSync(join(admin, name, "gitdir"), "utf8").trim();
      // A relative pointer is relative to its own admin dir, not to the process cwd.
      if (canonical(resolve(join(admin, name), pointer)) === wanted) await rm(join(admin, name), { recursive: true, force: true });
    } catch { /* gone meanwhile */ }
  }
}

/** The copies of `path` a previous discard moved aside and did not finish deleting. */
function asideCopiesOf(path: string): string[] {
  const parent = dirname(path);
  const prefix = basename(path) + ASIDE_MARK;
  try {
    return readdirSync(parent).filter((name) => name.startsWith(prefix)).map((name) => join(parent, name));
  } catch {
    return [];
  }
}

/**
 * The repository a linked worktree belongs to, read from its `.git` file
 * (`gitdir: <common dir>/worktrees/<name>`). Null when the file is gone or does
 * not describe a linked worktree: then no git command is run for it, only the
 * folder goes, and its registration (prunable) goes with the next discard in
 * that repository. Such a folder was what the macOS $TMPDIR cleaner made of a
 * checkout left unread for three days.
 */
export function worktreeRepoOf(dir: string): string | null {
  let text: string;
  try { text = readFileSync(join(dir, ".git"), "utf8"); } catch { return null; }
  const line = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
  if (!line) return null;
  const adminDir = resolve(dir, line);
  if (basename(dirname(adminDir)) !== "worktrees") return null;
  const common = dirname(dirname(adminDir));
  return basename(common) === ".git" ? dirname(common) : common;
}
