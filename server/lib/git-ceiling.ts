/**
 * The ONE place where a git process of the server gets its search ceiling.
 *
 * A folder that lost its own `.git` is not "no repo": git walks UP the tree and
 * answers for whatever repo it finds (a stray `git init` in the home directory,
 * once), and a write there stages the parent's whole content. `spawnBounded` is
 * where every server git process is born, so the guard lives there and no
 * caller has to remember it. Reads are left alone; only subcommands that write
 * get `GIT_CEILING_DIRECTORIES` set to the parent of the folder, which makes
 * git stop looking above it.
 *
 * A folder may legitimately be a subfolder of a bigger repo (a project opened
 * on a package), so the ceiling is only applied when the repo found above is
 * reached through a `worktrees` folder, or is rooted at the home directory or
 * above it. Same rule as `isOwnGitRoot({ strict: false })`.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";

const WRITING = new Set([
  "add", "commit", "reset", "merge", "cherry-pick", "checkout", "switch", "restore", "rebase", "stash",
  "write-tree", "commit-tree", "update-ref", "update-index", "rm", "mv", "clean", "am", "apply",
  "revert", "pull", "read-tree", "symbolic-ref", "gc", "prune", "branch", "tag", "worktree", "fetch",
]);

const real = (p: string): string => {
  try { return realpathSync(p); } catch { return resolve(p); }
};

/** Where git would stop, or null when `dir` has no repo of its own at all above or at it. */
function nearestRepoRoot(dir: string): string | null {
  let cur = real(dir);
  for (;;) {
    if (existsSync(resolve(cur, ".git"))) return cur;
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

/** `git [-C dir]... [-c k=v]... <sub>`: the folder git works in and the subcommand. */
function parseGit(argv: string[], cwd: string): { dir: string; sub: string } | null {
  let dir = cwd;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-C") { dir = resolve(dir, argv[++i] ?? "."); continue; }
    if (a === "-c") { i++; continue; }
    if (a.startsWith("-")) continue;
    return { dir, sub: a };
  }
  return null;
}

/** Env to launch git with, or null when it needs no change. */
export function gitCeilingEnv(
  argv: string[],
  cwd: string | undefined,
  env: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> | null {
  if (basename(argv[0] ?? "").replace(/\.exe$/i, "") !== "git") return null;
  const base = env ?? process.env;
  if (base.GIT_DIR || base.GIT_CEILING_DIRECTORIES !== undefined) return null;
  const parsed = parseGit(argv, cwd ?? process.cwd());
  if (!parsed || !WRITING.has(parsed.sub)) return null;
  const dir = real(parsed.dir);
  if (!existsSync(dir)) return null;
  const top = nearestRepoRoot(dir);
  if (top === null || top === dir) return null;
  const home = real(process.env.HOME || homedir());
  const unsafe = dir.split(sep).includes("worktrees") || home === top || home.startsWith(top + sep) || top === sep;
  if (!unsafe) return null;
  return { ...base, GIT_CEILING_DIRECTORIES: dirname(dir) };
}
