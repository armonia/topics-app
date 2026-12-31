/**
 * The birth of a worktree, for the manager and for the throwaway checkouts.
 *
 * It is written in Rust (`native/turn-host/src/worktree_add.rs`, the
 * `--worktree-add` command of the turn host): where the disk clones (APFS,
 * btrfs, XFS) the new checkout shares its blocks with the main one, elsewhere it
 * is a plain `git worktree add`. With no binary that knows the command (never
 * built, or older) the plain git road below does the same work, in full.
 */
import { cpSync, existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { turnHostBinary } from "../providers/native/turn-host-binary";
import { SPAWN_TIMEOUT, spawnBounded } from "../../scripts/lib/git/bounded-spawn";
import { worktreeGitArgs } from "./worktree-platform";
import { WorktreeOperationError } from "./worktree-folder-removal";

export type RunGit = (cwd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

/** `--features` answers, by binary and build time: asked once per build. */
const known = new Map<string, boolean>();

/** The turn host, when it can make a worktree. An older one reads a closed stdin and exits 1. */
export async function worktreeBirthBinary(bin: string = turnHostBinary()): Promise<string | null> {
  let key: string;
  try {
    key = `${bin}:${statSync(bin).mtimeMs}`;
  } catch {
    return null;
  }
  let able = known.get(key);
  if (able === undefined) {
    try {
      const proc = spawnBounded([bin, "--features"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeoutMs: SPAWN_TIMEOUT.query });
      const out = await new Response(proc.stdout).text();
      able = (await proc.exited) === 0 && out.split(/\r?\n/).includes("worktree-add");
    } catch {
      able = false;
    }
    known.set(key, able);
  }
  return able ? bin : null;
}

/**
 * `git worktree add <addArgs>` in `projectPath`, making the folder `absPath`.
 * `birthBin: null` leaves it all to `runGit` (a caller that stands in for git).
 */
export async function addWorktree(runGit: RunGit, projectPath: string, absPath: string, addArgs: string[], birthBin?: string | null): Promise<void> {
  const bin = birthBin === undefined ? await worktreeBirthBinary() : birthBin;
  if (!bin) return addWithGit(runGit, projectPath, absPath, addArgs);
  const proc = spawnBounded([bin, "--worktree-add", "--repo", projectPath, "--path", absPath, "--", ...addArgs], {
    cwd: projectPath,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeoutMs: SPAWN_TIMEOUT.long,
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exitCode = (await proc.exited) ?? 124;
  if (exitCode !== 0) throw new WorktreeOperationError(`git worktree add failed (exit ${exitCode})`, stderr.trim(), exitCode);
  console.log(`[WorktreeManager] checkout { worktree: ${absPath}, report: ${stdout.trim().split("\n").pop()} }`);
}

/** A git that answers with an exit code instead of throwing. */
export type CodeGit = (cwd: string, args: string[]) => Promise<{ code: number; stdout?: string; stderr?: string }>;

/** `addWorktree` of a detached `ref`, for the callers of the throwaway checkouts: answers, never throws. */
export async function addDetachedWorktree(git: CodeGit, repoPath: string, path: string, ref: string, birthBin?: string | null): Promise<{ code: number; stderr: string }> {
  const runGit: RunGit = async (cwd, args) => {
    const r = await git(cwd, args);
    if (r.code !== 0) throw new WorktreeOperationError(`git ${args.join(" ")} failed`, r.stderr ?? "", r.code);
    return { stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  try {
    await addWorktree(runGit, repoPath, path, ["--detach", path, ref], birthBin);
    return { code: 0, stderr: "" };
  } catch (err) {
    const failed = err as Partial<WorktreeOperationError>;
    return { code: failed.code || 1, stderr: failed.stderr || String(failed.message ?? err) };
  }
}

/**
 * The same with git alone, git-crypt aware.
 *
 * git-crypt (0.8.0) looks for its key in `<git-dir>/git-crypt/keys/default`, and
 * a worktree has a git-dir of its own (`.git/worktrees/<name>`) where the key is
 * not: the checkout inside `worktree add` runs the smudge filter, which exits 1
 * ("Unable to open key file"), and the worktree never exists. So: add without a
 * checkout, copy the common repo's `git-crypt` folder, then check out.
 */
async function addWithGit(runGit: RunGit, projectPath: string, absPath: string, addArgs: string[]): Promise<void> {
  const keys = await gitCryptDir(runGit, projectPath);
  if (!keys) {
    await runGit(projectPath, worktreeGitArgs(["worktree", "add", ...addArgs]));
    return;
  }
  await runGit(projectPath, worktreeGitArgs(["worktree", "add", "--no-checkout", ...addArgs]));
  try {
    const gitDir = resolve(absPath, (await runGit(absPath, ["rev-parse", "--git-dir"])).stdout.trim());
    const link = join(gitDir, "git-crypt");
    // Copy, never link: on Windows `worktree remove` follows a junction and deletes the real key.
    if (!existsSync(link)) cpSync(keys, link, { recursive: true });
    await runGit(absPath, ["reset", "--hard", "--quiet"]);
  } catch (err) {
    // Half-made worktree: drop the folder and its registration so the card leaves no residue.
    await runGit(projectPath, ["worktree", "remove", "--force", absPath]).catch(() => {});
    await runGit(projectPath, ["worktree", "prune"]).catch(() => {});
    // The branch made by `-b` goes too, or the next attempt dies on "branch already exists".
    if (addArgs[0] === "-b") await runGit(projectPath, ["branch", "-D", addArgs[1]!]).catch(() => {});
    throw err;
  }
  console.log(`[WorktreeManager] git-crypt key dir copied into worktree git-dir { worktree: ${absPath} }`);
}

/** `<common-dir>/git-crypt` when the repo has git-crypt initialised, else null. */
async function gitCryptDir(runGit: RunGit, projectPath: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(projectPath, ["rev-parse", "--git-common-dir"]);
    // A git that only answers a code says nothing here: no guessing from the project folder.
    if (!stdout.trim()) return null;
    const dir = join(resolve(projectPath, stdout.trim()), "git-crypt");
    return existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
}
