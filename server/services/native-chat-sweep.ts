/**
 * THE SWEEP OF NATIVE-CHAT CHECKOUTS (`_scratch/native-chat/{id}`).
 *
 * `ensureIsolatedWorkspace` makes one checkout per native session bound to the
 * production checkout, and nothing ever removed them: on 14/12 there were 190
 * of ~175 MB each (31 GB) and the Mac disk hit 96%.
 *
 * A checkout goes ONLY when nothing in it can be lost:
 * - its session has no live turn,
 * - no file outside `.git` and `node_modules` changed for `idleMs` (12 hours),
 * - `git status --porcelain --ignored` is empty apart from `node_modules`
 *   (untracked and ignored files such as `.env` or a DB keep it),
 * - HEAD is contained in a remote branch (`git branch -r --contains HEAD`),
 * - no turn claimed it since the run started and it is still not live, both
 *   read again under the per-checkout lock (`native-chat-lock.ts`) right
 *   before removal, so a turn starting mid-run is never left in a removed folder,
 * - the commits only its reflog or an autostash reaches are under a ref first
 *   (`worktree-gc-salvage.ts`),
 * - `git worktree remove` WITHOUT `--force` accepts it. No `worktree prune`:
 *   remove drops its own registration, and a global prune on the production
 *   repo would also drop other worktrees whose folder is merely missing.
 * With `worktree_gc_mode` on `list` nothing goes (`listOnly`); on `saved` the gate asks its own rule too.
 * A removed checkout is made again by `ensureIsolatedWorkspace` on the next turn.
 *
 * Runs off the GC timer, throttled to once per hour (`createNativeChatSweeper`), capped at
 * `maxPerRun` removals, all async (no sync walk in the event loop).
 */
import { readdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir, scratchId } from "./worktree-scratch";
import { worktreeRepoOf } from "../lib/worktree-discard";
import { defaultRunGit, type GitRunner } from "../../scripts/lib/git/own-commits";
import { salvageCheckout } from "./worktree-gc-salvage";
import type { CleanupGate } from "./cleanup-gate";
import { isKeptByStatus } from "./worktree-gc-saved";
import { lastNativeChatClaim, withNativeChatLock } from "./native-chat-lock";

// 12 hours of quiet: on 17/12 a 3-day window with 20 removals per hour left 136 checkouts (~20 GB).
// The other guards (clean, HEAD on a remote branch, no live turn, lock) carry the safety, not the wait.
export const NATIVE_CHAT_IDLE_MS = 12 * 60 * 60_000;
export const NATIVE_CHAT_SWEEP_EVERY_MS = 60 * 60_000;
// One run can drain a backlog of that size; each removal is a few git calls, all async.
export const NATIVE_CHAT_SWEEP_MAX = 150;

export interface NativeChatSweepOptions {
  root?: string;
  git?: GitRunner;
  /** Session keys with a turn in flight: their checkouts are never judged. */
  liveSessionKeys: () => Iterable<string>;
  /** `worktree_gc_mode` is `list`: nothing goes. Asked at every run and again before each removal. */
  listOnly: () => boolean;
  /** The cleanup gate (`cleanup-gate.ts`): asked under the lock, right before the removal. */
  gate?: CleanupGate;
  idleMs?: number;
  maxPerRun?: number;
  now?: () => number;
}

export interface NativeChatSweepResult {
  removed: string[];
  kept: { path: string; reason: string }[];
}

const SKIP_DIRS = new Set([".git", "node_modules"]);

/** True when some file outside `.git`/`node_modules` changed after `since` (stops at the first). */
async function changedSince(dir: string, since: number): Promise<boolean> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return false; }
  for (const e of entries) {
    if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
    const p = join(dir, e.name);
    try {
      const st = await lstat(p);
      if (st.mtimeMs > since) return true;
      if (st.isDirectory() && await changedSince(p, since)) return true;
    } catch { /* gone meanwhile */ }
  }
  return false;
}

/** Why the checkout must stay, or null when it can go. */
export async function reasonToKeep(git: GitRunner, path: string, since: number, repo: string, refreshed: Map<string, Promise<boolean>>): Promise<string | null> {
  if (await changedSince(path, since)) return "recent";
  const st = await git(path, ["status", "--porcelain", "--ignored"]);
  if (st.code !== 0) return "status-failed";
  const dirty = st.stdout.split("\n").filter(isKeptByStatus);
  if (dirty.length > 0) return "dirty";
  // A branch deleted on the remote still shows in the local remote refs: refresh them (once per
  // repo per run) before judging, and keep the checkout when the remote cannot be reached.
  if (!refreshed.has(repo)) refreshed.set(repo, git(repo, ["fetch", "--prune", "--quiet", "origin"]).then((f) => f.code === 0));
  if (!(await refreshed.get(repo))) return "fetch-failed";
  const rc = await git(path, ["branch", "-r", "--contains", "HEAD"]);
  if (rc.code !== 0 || rc.stdout.trim() === "") return "not-on-remote";
  return null;
}

export async function sweepNativeChatCheckouts(opts: NativeChatSweepOptions): Promise<NativeChatSweepResult> {
  const git = opts.git ?? defaultRunGit;
  const runStart = Date.now();
  const now = (opts.now ?? Date.now)();
  const since = now - (opts.idleMs ?? NATIVE_CHAT_IDLE_MS);
  const max = opts.maxPerRun ?? NATIVE_CHAT_SWEEP_MAX;
  const dir = scratchDir("native-chat", opts.root);
  const live = new Set([...opts.liveSessionKeys()].map((k) => scratchId(k)));
  const result: NativeChatSweepResult = { removed: [], kept: [] };
  const refreshed = new Map<string, Promise<boolean>>();
  const isLive = (name: string) => [...opts.liveSessionKeys()].some((k) => scratchId(k) === name);
  let names: string[];
  try { names = await readdir(dir); } catch { return result; }
  opts.gate?.begin();
  for (const name of names) {
    if (result.removed.length >= max) break;
    const path = join(dir, name);
    if (live.has(name)) { result.kept.push({ path, reason: "live" }); continue; }
    const repo = worktreeRepoOf(path);
    if (!repo) { result.kept.push({ path, reason: "not-a-worktree" }); continue; }
    const why = await reasonToKeep(git, path, since, repo, refreshed);
    if (why) { result.kept.push({ path, reason: why }); continue; }
    // The judgement above took seconds: a turn may have started since. Decide again under the lock.
    const outcome = await withNativeChatLock(name, async () => {
      if (opts.listOnly?.() !== false) return "list-only";
      const branch = (await git(path, ["symbolic-ref", "--short", "--quiet", "HEAD"])).stdout.trim() || null;
      const notSaved = await opts.gate?.unsaved({ path, repo, branch });
      if (notSaved) return notSaved;
      const unsaved = await salvageCheckout(path, repo, git);
      if (unsaved) return unsaved;
      if (lastNativeChatClaim(name) >= runStart) return "claimed";
      if (isLive(name)) return "live";
      // No --force: git itself refuses a tree that became dirty meanwhile.
      if (opts.gate) return (await opts.gate.remove({ path, repo, branch })) || null;
      const rm = await git(repo, ["worktree", "remove", path]);
      return rm.code === 0 ? null : "remove-refused";
    });
    if (outcome) { result.kept.push({ path, reason: outcome }); continue; }
    result.removed.push(path);
  }
  const reasons: Record<string, number> = {};
  for (const k of result.kept) reasons[k.reason] = (reasons[k.reason] ?? 0) + 1;
  await opts.gate?.report(reasons, result.kept);
  return result;
}

/**
 * The sweep as the GC timer calls it: at most once per `everyMs`, one run at a
 * time, never throwing. The timer fires every 30 minutes; this keeps it hourly.
 */
export function createNativeChatSweeper(opts: NativeChatSweepOptions & { everyMs?: number }) {
  const everyMs = opts.everyMs ?? NATIVE_CHAT_SWEEP_EVERY_MS;
  let last = -Infinity;
  let running: Promise<NativeChatSweepResult | null> | null = null;
  return function maybeSweep(): Promise<NativeChatSweepResult | null> {
    // Before the clock: the first round after the switch goes to `remove` does not wait an hour.
    if (opts.listOnly?.() !== false) return Promise.resolve(null);
    const now = (opts.now ?? Date.now)();
    if (running || now - last < everyMs) return running ?? Promise.resolve(null);
    last = now;
    running = sweepNativeChatCheckouts(opts)
      .then((r) => {
        if (r.removed.length > 0) console.log(`[native-chat-sweep] removed ${r.removed.length} idle checkout(s)`);
        return r;
      })
      .catch((err) => { console.warn("[native-chat-sweep] failed", err); return null; })
      .finally(() => { running = null; });
    return running;
  };
}
