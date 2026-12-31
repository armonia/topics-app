/**
 * What git says about a delivery that does not merge (KANBAN-RECON-07): which
 * files, which cards changed them, whether the mechanical cure is enough, and
 * whether two commits carry the same work.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { runGit } from "../../scripts/lib/git/run-git";
import { conflictedFiles } from "./scheduled-review-inspect";
import { normalizePatch } from "./task-automerge";
import { ensureScratchDir } from "./worktree-scratch";

export type Git = (cwd: string, args: string[], timeoutMs?: number) => Promise<{ code: number | null; stdout: string; stderr?: string }>;

export const defaultGit: Git = (cwd, args, timeoutMs = SPAWN_TIMEOUT.query) => runGit(cwd, args, { timeoutMs });

/** Generated lists: regenerated from their sources, never part of a card's own work. */
export const MIGRATIONS_MANIFEST = "scripts/lib/db/migrations-embedded.ts";
const MANIFEST_SCRIPT = "scripts/gen-migrations-manifest.ts";

/** `origin/main` when the repository has one, else the local `main`. A failed fetch compares against a stale copy. */
export async function mainRefOf(git: Git, repo: string): Promise<string> {
  await git(repo, ["fetch", "--quiet", "origin", "main"], SPAWN_TIMEOUT.write).catch(() => undefined);
  const origin = await git(repo, ["rev-parse", "--verify", "--quiet", "origin/main^{commit}"]);
  return origin.code === 0 && origin.stdout.trim() ? "origin/main" : "main";
}

export type MergeProbe = { state: "clean" } | { state: "conflict"; files: string[] } | { state: "unknown" };

/** Does `commit` merge into `base`? Read without touching any checkout. */
export async function probeMerge(git: Git, repo: string, base: string, commit: string): Promise<MergeProbe> {
  const r = await git(repo, ["merge-tree", "--write-tree", "--name-only", base, commit]);
  // A spawn that failed answers 1 too: only a tree line on stdout is an answer.
  if (!/^[0-9a-f]{40,64}/.test(r.stdout)) return { state: "unknown" };
  if (r.code === 0) return { state: "clean" };
  return r.code === 1 ? { state: "conflict", files: conflictedFiles(r.stdout) } : { state: "unknown" };
}

export interface ChangedBy {
  /** Short card id, or null for a change no card accounts for. */
  card: string | null;
  title: string;
}

const CARD_TAG = /\bcard[ /-]([0-9a-f]{8})\b/i;

/** Who changed the conflicting files on main since the delivery left it: cards first named by their commits. */
export async function changedBy(
  git: Git, repo: string, base: string, commit: string, files: readonly string[],
  cardOfCommit: (sha: string) => { id: string; title: string } | null,
): Promise<ChangedBy[]> {
  if (files.length === 0) return [];
  const r = await git(repo, ["log", "--format=%H%x1f%s%x1f%b%x1e", "--max-count=30", `${commit}..${base}`, "--", ...files]);
  if (r.code !== 0) return [];
  const seen = new Map<string, ChangedBy>();
  for (const entry of r.stdout.split("\x1e")) {
    const [sha, subject = "", body = ""] = entry.trim().split("\x1f");
    if (!sha) continue;
    const known = cardOfCommit(sha);
    const tag = known?.id.slice(0, 8) ?? CARD_TAG.exec(`${subject}\n${body}`)?.[1]?.toLowerCase() ?? null;
    const key = tag ?? subject;
    if (!seen.has(key)) seen.set(key, { card: tag, title: known?.title ?? subject });
  }
  return [...seen.values()].slice(0, 8);
}

/** The work a commit carries over `base`, hunk positions and generated lists left out; null = cannot tell. */
async function workOf(git: Git, repo: string, base: string, commit: string): Promise<string | null> {
  const fork = (await git(repo, ["merge-base", base, commit])).stdout.trim();
  if (!fork) return null;
  const d = await git(repo, ["diff", "--binary", "--full-index", "--no-renames", fork, commit, "--", ".", `:(exclude)${MIGRATIONS_MANIFEST}`]);
  return d.code === 0 ? normalizePatch(d.stdout) ?? "" : null;
}

/** Same work on both commits. Unreadable counts as changed: a verdict is only kept on proof. */
export async function sameWork(git: Git, repo: string, base: string, before: string, after: string): Promise<boolean> {
  const [a, b] = [await workOf(git, repo, base, before), await workOf(git, repo, base, after)];
  return a !== null && a === b;
}

export type Refresh =
  | { kind: "refreshed"; commit: string }
  /** Main is already in the branch: nothing mechanical left to do. */
  | { kind: "nothing" }
  /** The merge needs somebody who knows the code. */
  | { kind: "needs_author"; files: string[] }
  /** The local branch cannot follow: nothing was published, and only its author can sort it out. */
  | { kind: "blocked"; why: string }
  | { kind: "failed"; why: string };

/**
 * The head of the branch on origin when it is ahead of the delivery, else the delivery. A run cut between the push
 * and the local branch leaves origin ahead: starting from the delivery again, every later push would be refused.
 */
async function publishedHead(git: Git, repo: string, branch: string, commit: string): Promise<string> {
  const tracking = `refs/remotes/origin/${branch}`;
  if ((await git(repo, ["fetch", "--quiet", "origin", `+refs/heads/${branch}:${tracking}`], SPAWN_TIMEOUT.write)).code !== 0) return commit;
  const head = (await git(repo, ["rev-parse", "--verify", "--quiet", tracking])).stdout.trim();
  return head && (await git(repo, ["merge-base", "--is-ancestor", commit, head])).code === 0 ? head : commit;
}

/**
 * THE MECHANICAL CURE, with no agent turn: merge main into the delivered
 * branch, regenerate the migrations list and publish with a plain push. GitHub
 * ignores `merge=union`, so it reports a conflict on a list that merges here.
 */
export async function refreshBase(
  git: Git, repo: string, base: string, branch: string, commit: string,
  regenerate: (cwd: string) => Promise<{ code: number }>,
): Promise<Refresh> {
  const start = await publishedHead(git, repo, branch, commit);
  if (start === commit && (await git(repo, ["merge-base", "--is-ancestor", base, commit])).code === 0) return { kind: "nothing" };
  const dir = join(ensureScratchDir("realign"), `${commit.slice(0, 12)}-${process.pid}`);
  const drop = () => git(repo, ["worktree", "remove", "--force", dir], SPAWN_TIMEOUT.long).catch(() => undefined);
  await drop();
  const add = await git(repo, ["worktree", "add", "--detach", dir, start], SPAWN_TIMEOUT.long);
  if (add.code !== 0) return { kind: "failed", why: `git worktree add: ${(add.stderr ?? "").trim().slice(-200)}` };
  try {
    const merge = await git(dir, ["merge", "--no-edit", base], SPAWN_TIMEOUT.write);
    const generated = existsSync(join(dir, MANIFEST_SCRIPT));
    if (merge.code !== 0) {
      const files = (await git(dir, ["diff", "--diff-filter=U", "--name-only"])).stdout.split("\n").filter(Boolean);
      if (files.length === 0) return { kind: "failed", why: `git merge: ${(merge.stderr ?? merge.stdout).trim().slice(-200)}` };
      if (!generated || files.some((f) => f !== MIGRATIONS_MANIFEST)) return { kind: "needs_author", files };
    }
    if (generated) {
      if ((await regenerate(dir)).code !== 0) return { kind: "failed", why: "the migrations list could not be regenerated" };
      await git(dir, ["add", "--", MIGRATIONS_MANIFEST]);
      const midMerge = (await git(dir, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])).code === 0;
      const dirty = (await git(dir, ["diff", "--cached", "--name-only"])).stdout.trim() !== "";
      if (midMerge || dirty) {
        const c = await git(dir, midMerge ? ["commit", "--no-edit"] : ["commit", "-m", "Regenerate the migrations list after the merge"], SPAWN_TIMEOUT.write);
        if (c.code !== 0) return { kind: "failed", why: `git commit: ${(c.stderr ?? c.stdout).trim().slice(-200)}` };
      }
    }
    const head = (await git(dir, ["rev-parse", "HEAD"])).stdout.trim();
    if (!head || head === commit) return { kind: "nothing" };
    // Asked before publishing: a push the local branch cannot follow would leave every later round failing.
    if (!await canMoveBranch(git, repo, branch, commit, head)) return { kind: "blocked", why: `the local branch ${branch} cannot be moved` };
    if ((await git(repo, ["remote", "get-url", "origin"])).code === 0) {
      const push = await git(repo, ["push", "origin", `${head}:refs/heads/${branch}`], SPAWN_TIMEOUT.long);
      if (push.code !== 0) return { kind: "failed", why: `git push: ${(push.stderr ?? "").trim().slice(-200)}` };
    }
    const moved = await moveBranch(git, repo, branch, commit, head);
    return moved ? { kind: "refreshed", commit: head } : { kind: "failed", why: `the local branch ${branch} could not be moved` };
  } finally { await drop(); }
}

/** The local branch, where it is and the checkout that holds it, if any. */
async function localBranch(git: Git, repo: string, branch: string): Promise<{ ref: string; at: string; checkout: string | null }> {
  const ref = `refs/heads/${branch}`;
  const at = (await git(repo, ["rev-parse", "--verify", "--quiet", ref])).stdout.trim();
  const trees = (await git(repo, ["worktree", "list", "--porcelain"])).stdout.split("\n\n");
  const checkout = trees.find((w) => w.split("\n").includes(`branch ${ref}`))?.split("\n")[0]?.replace(/^worktree /, "") ?? null;
  return { ref, at, checkout };
}

/** Would `moveBranch` succeed? Read only: a dry run tells whether a checkout would lose files. */
async function canMoveBranch(git: Git, repo: string, branch: string, from: string, to: string): Promise<boolean> {
  const { at, checkout } = await localBranch(git, repo, branch);
  if (!at) return true;
  if (at === to) return true;
  if (at !== from) return false;
  if (!checkout) return true;
  await git(checkout, ["update-index", "-q", "--refresh"]);
  return (await git(checkout, ["read-tree", "-m", "-u", "--dry-run", from, to], SPAWN_TIMEOUT.write)).code === 0;
}

/** Fast-forwards the local branch; a checkout of it is moved along, and refuses when its files would be lost. */
async function moveBranch(git: Git, repo: string, branch: string, from: string, to: string): Promise<boolean> {
  const { ref, at, checkout } = await localBranch(git, repo, branch);
  if (!at) return (await git(repo, ["update-ref", ref, to])).code === 0;
  if (at === to) return true;
  if (at !== from) return false;
  if (checkout) return (await git(checkout, ["merge", "--ff-only", "--quiet", to], SPAWN_TIMEOUT.write)).code === 0;
  return (await git(repo, ["update-ref", ref, to, from])).code === 0;
}
