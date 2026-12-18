/**
 * Fail-closed guard for every git the server runs on a worktree: a folder that
 * lost its own `.git` is not "no repo", it is whatever repo git finds walking
 * UP the tree (a stray `git init` in the home directory, for one). A write
 * there stages the parent's whole content under the parent's index lock.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { runGit } from "./run-git";
import { SPAWN_TIMEOUT } from "./bounded-spawn";

const real = (p: string): string => {
  try { return realpathSync(p); } catch { return resolve(p); }
};

/**
 * True when `dir` is the top level of the repo git resolves for it.
 * `strict: false` (a project folder may legitimately be a subfolder of a bigger
 * repo, but never a folder under a `worktrees` directory) only refuses a repo rooted at the home directory or above it.
 */
export async function isOwnGitRoot(dir: string, opts: { strict?: boolean } = {}): Promise<boolean> {
  const r = await runGit(dir, ["rev-parse", "--show-toplevel"], { timeoutMs: SPAWN_TIMEOUT.query });
  if (r.code !== 0) return false;
  const top = real(r.stdout.trim());
  if (!top) return false;
  if (top === real(dir)) return true;
  // A worktree folder must be its own repo root, whatever the caller's mode.
  if (opts.strict !== false || real(dir).split(sep).includes("worktrees")) return false;
  const home = real(process.env.HOME || homedir());
  return !(home === top || home.startsWith(top + sep) || top === sep);
}
