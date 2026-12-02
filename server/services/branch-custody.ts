/**
 * THE SINGLE GUARD BEFORE AN AUTOMATIC `branch -D` (2026-12-02, Attilio's rule:
 * unmerged work is never thrown away).
 *
 * An automatic cleanup may free the folder of unmerged work, never its commits.
 * Before deleting a branch we ask whether it holds commits the base
 * (`origin/<base>`, or `<base>` where there is no origin) lacks:
 *  - the tip is an ancestor of the base, or `git cherry` shows only "-": merged,
 *    deleted as always, no new ref;
 *  - otherwise a custody ref is planted on the tip, under `refs/topics/archive/`
 *    (which `alreadyArchived` already reads), named after branch and date; the
 *    branch goes only once the ref reads back the tip;
 *  - any git error, or no base found: the branch stays (fail-closed).
 *
 * A branch is a 41-byte pointer: keeping it costs nothing, losing it costs the
 * work. So doubt always falls on the side of keeping.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRunGit, type GitRunner } from "./own-commits";
import { isWorktreeJunk } from "./worktree-junk";

export const CUSTODY_REF_PREFIX = "refs/topics/archive/custody/";

export type BranchCustodyVerdict =
  | { verdict: "merged" }
  | { verdict: "kept"; ref: string; sha: string }
  | { verdict: "refuse"; reason: string };

/** `topics/foo` + data → `refs/topics/archive/custody/topics/foo/2026-12-02T125700Z`. */
export function custodyRefName(branch: string, now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  // The branch is already a valid ref name; the trailing date keeps two custodies of one branch apart.
  return `${CUSTODY_REF_PREFIX}${branch}/${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6)}`;
}

/** The base to measure against: `origin/<base>` first, then `<base>`. `null` = neither exists. */
async function resolveBase(repoPath: string, baseRef: string, run: GitRunner): Promise<string | null> {
  const base = baseRef.replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  for (const cand of [`refs/remotes/origin/${base}`, `refs/heads/${base}`]) {
    const r = await run(repoPath, ["rev-parse", "--verify", "--quiet", `${cand}^{commit}`]);
    if (r.code === 0 && r.stdout.trim()) return cand;
  }
  return null;
}

/**
 * Decide and, when needed, plant the custody ref. Deletes nothing: the caller
 * runs `branch -D`, and only on `merged` or `kept`.
 */
export async function guardBranchDelete(args: {
  repoPath: string;
  branch: string;
  baseRef?: string | null;
  run?: GitRunner;
  now?: Date;
}): Promise<BranchCustodyVerdict> {
  const run = args.run ?? defaultRunGit;
  const head = await run(args.repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${args.branch}^{commit}`]);
  const sha = head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
    return { verdict: "refuse", reason: `testa del ramo ${args.branch} illeggibile` };
  }
  const base = await resolveBase(args.repoPath, args.baseRef || "main", run);
  if (!base) return { verdict: "refuse", reason: `base ${args.baseRef || "main"} introvabile` };

  const ancestor = await run(args.repoPath, ["merge-base", "--is-ancestor", sha, base]);
  if (ancestor.code === 0) return { verdict: "merged" };
  if (ancestor.code !== 1) return { verdict: "refuse", reason: `merge-base è uscito ${ancestor.code}` };

  const cherry = await run(args.repoPath, ["cherry", base, sha]);
  if (cherry.code !== 0) return { verdict: "refuse", reason: `git cherry è uscito ${cherry.code}` };
  const lines = cherry.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.every((l) => l.startsWith("-"))) return { verdict: "merged" };

  const ref = custodyRefName(args.branch, args.now);
  const updated = await run(args.repoPath, ["update-ref", ref, sha]);
  if (updated.code !== 0) return { verdict: "refuse", reason: `update-ref ${ref} è uscito ${updated.code}` };
  const back = await run(args.repoPath, ["rev-parse", "--verify", "--quiet", ref]);
  if (back.code !== 0 || back.stdout.trim() !== sha) return { verdict: "refuse", reason: `la ref ${ref} non rilegge la testa` };
  return { verdict: "kept", ref, sha };
}

/**
 * Does the worktree hold uncommitted changes (or untracked files)? `null` = git
 * could not tell, and the caller treats it as yes.
 */
export async function worktreeHasUncommitted(
  absPath: string,
  run: GitRunner = defaultRunGit,
  fallback?: { repoPath: string; branch: string | null },
): Promise<boolean | null> {
  const r = await run(absPath, ["status", "--porcelain"]);
  if (r.code === 0) return realDirt(r.stdout).length > 0;
  if (!fallback?.branch) return null;
  return dirtyAgainstBranch(absPath, fallback.repoPath, fallback.branch, run);
}

/**
 * Lost registration (the folder's `.git` points at a `.git/worktrees/<name>`
 * that no longer exists, WORKTREE-12): `status` in there exits 128 and the
 * folder would stay forever. The question is asked again from the repo, with a
 * temporary index loaded from the branch tip: changed files (`diff-files`) or
 * new non-ignored ones (`ls-files --others`) = work.
 */
async function dirtyAgainstBranch(absPath: string, repoPath: string, branch: string, run: GitRunner): Promise<boolean | null> {
  const common = await run(repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common.code !== 0) return null;
  const dir = await mkdtemp(join(tmpdir(), "custody-idx-"));
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    const g = ["--git-dir", common.stdout.trim(), "--work-tree", absPath];
    const read = await run(repoPath, [...g, "read-tree", `refs/heads/${branch}`], { env });
    if (read.code !== 0) return null;
    await run(repoPath, [...g, "update-index", "-q", "--refresh"], { env });
    const changed = await run(repoPath, [...g, "diff-files", "--quiet"], { env });
    if (changed.code === 1) return true;
    if (changed.code !== 0) return null;
    const untracked = await run(repoPath, [...g, "ls-files", "--others", "--exclude-standard"], { env });
    if (untracked.code !== 0) return null;
    return untracked.stdout.split("\n").filter((p) => p && !isWorktreeJunk(p)).length > 0;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Righe di `status --porcelain` che sono lavoro vero: tolti gli scarti degli
 * strumenti (`.topics-daemon/`, `graphify-out/`, ...), che la review gia'
 * considera puliti. Senza questo filtro il worktree di una card atterrata, con
 * solo `.topics-daemon/` non ignorato, non si toglierebbe mai.
 */
function realDirt(porcelain: string): string[] {
  return porcelain
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).replace(/^"|"$/g, ""))
    .filter((p) => !isWorktreeJunk(p));
}
