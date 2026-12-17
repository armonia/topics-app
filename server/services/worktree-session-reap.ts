/**
 * Session-end reap: when a session that owned a worktree of its own ends (a sub-agent
 * stopped or retired, a chat archived), that worktree goes right away instead of
 * waiting for the 7-day idle sweep (`worktree-idle-sweep.ts`).
 *
 * WHY. Agents, reviewers and chats left ~35 worktrees a day, ~100 GB at steady state,
 * on a disk that stops creating worktrees under 30 GB free (card 3b4b54a4).
 *
 * It is the idle sweep's own decision with the clocks switched off, so every safety
 * check is the same one: HEAD unreadable means keep, nothing unpublished (a commit on
 * neither origin nor main), no change or untracked file, no ignored file of its own,
 * no active card, lsof asked again right before the removal. On top of that, one
 * check only this path needs: the worktree must be REGISTERED (a row of its own) and
 * no other live session may still own it (an unarchived chat, a running sub-agent
 * with the same cwd). The branch stays. The main checkout is never touched.
 * A worktree that stays is logged with the reason; the idle sweep still covers it.
 */
import type { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import {
  activeCardOver, idleSweepOffReason, listWorktrees, openPathsProbeAsync, runIdleSweep,
  type IdlePolicy, type SweepDeps,
} from "./worktree-idle-sweep";
import { spawnSync } from "node:child_process";

/** Both clocks at minus infinity: "idle long enough" is always true, every other check is untouched. */
const NO_WAIT: IdlePolicy = { removeAfterDays: Number.NEGATIVE_INFINITY, slimAfterHours: Number.NEGATIVE_INFINITY };

export type SessionReapOutcome = { removed: true } | { removed: false; reason: string };

export interface SessionReapDeps {
  db: Pick<Database, "prepare">;
  now?: number;
  /** Overrides for tests; defaults are the idle sweep's own. */
  probeOpenPaths?: SweepDeps["probeOpenPaths"];
  remove?: SweepDeps["remove"];
  ownIgnored?: SweepDeps["ownIgnored"];
  landedByPr?: SweepDeps["landedByPr"];
  env?: NodeJS.ProcessEnv;
  switchDir?: string;
  log?: (line: string) => void;
}

function topLevel(cwd: string): string | null {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 30_000 });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** Why another live session still owns the worktree at `paths`, or null when nobody does. */
function liveOwner(db: Pick<Database, "prepare">, paths: readonly string[]): string | null {
  try {
    for (const p of paths) {
      const row = db.prepare("SELECT id FROM worktrees WHERE abs_path = ?").get(p) as { id?: string } | null;
      if (!row?.id) continue;
      if (db.prepare("SELECT 1 AS x FROM topics WHERE worktree_id = ? AND COALESCE(archived, 0) = 0 LIMIT 1").get(row.id)) return "live-chat";
    }
    for (const p of paths) {
      if (db.prepare("SELECT 1 AS x FROM subagents WHERE cwd = ? AND state = 'running' LIMIT 1").get(p)) return "live-subagent";
    }
    return null;
  } catch {
    return "owner-probe-failed";
  }
}

function registered(db: Pick<Database, "prepare">, paths: readonly string[]): boolean | null {
  try {
    return paths.some((p) => !!db.prepare("SELECT 1 AS x FROM worktrees WHERE abs_path = ? LIMIT 1").get(p));
  } catch {
    return null;
  }
}

/** Reaps the worktree whose folder is (or contains) `cwd`, when it is safe. Never throws. */
export async function reapSessionWorktree(cwd: string, deps: SessionReapDeps): Promise<SessionReapOutcome> {
  const log = deps.log ?? (() => {});
  const keep = (reason: string): SessionReapOutcome => {
    log(`[worktree-reap] kept ${cwd}: ${reason}`);
    return { removed: false, reason };
  };
  try {
    const off = idleSweepOffReason(deps.env, deps.switchDir);
    if (off) return keep("off");
    const top = topLevel(cwd);
    if (!top) return keep("not-a-worktree");
    const entry = listWorktrees(top).find((e) => e.path === top);
    if (!entry || entry.isMain) return keep("main-checkout");
    let real = top;
    try { real = realpathSync(top); } catch { /* listed path only */ }
    const paths = [...new Set([top, real, entry.path])];
    const reg = registered(deps.db, paths);
    if (reg === null) return keep("registry-unreadable");
    if (!reg) return keep("not-registered");
    const owner = liveOwner(deps.db, paths);
    if (owner) return keep(owner);

    const report = await runIdleSweep([entry], {
      now: deps.now ?? Date.now(),
      policy: NO_WAIT,
      apply: true,
      openPaths: await (deps.probeOpenPaths ?? openPathsProbeAsync)(),
      activeCardFor: activeCardOver(deps.db),
      landedByPr: deps.landedByPr,
      ownIgnored: deps.ownIgnored,
      probeOpenPaths: deps.probeOpenPaths ?? openPathsProbeAsync,
      // Kept worktrees are not slimmed here: that stays the idle sweep's job.
      slim: async () => ({ removed: [], bytes: 0, refused: [], errors: [] }),
      remove: deps.remove,
      env: deps.env,
      switchDir: deps.switchDir,
    });
    if (report.removed.count > 0) {
      log(`[worktree-reap] removed ${entry.path}, branch ${entry.branch ?? "(detached)"} kept`);
      return { removed: true };
    }
    if (report.flagged.length > 0) return keep("unpublished-commits");
    if (report.errors.length > 0) return keep(`error: ${report.errors[0].message}`);
    const reason = Object.keys(report.skipped)[0] ?? Object.keys(report.removalBlocked)[0] ?? "kept";
    return keep(reason);
  } catch (err) {
    return keep(`error: ${(err as Error)?.message ?? String(err)}`);
  }
}

let queue: Promise<unknown> = Promise.resolve();

/** Fire and forget, one at a time: lsof is heavy and two session ends are often a few ms apart. */
export function scheduleSessionWorktreeReap(cwd: string | null | undefined, deps: SessionReapDeps): void {
  if (!cwd) return;
  queue = queue.then(() => reapSessionWorktree(cwd, deps)).catch(() => {});
}
