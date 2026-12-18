/**
 * Session-end reap: a worktree that belonged to a session which can no longer be
 * resumed goes right away, instead of waiting for the 7-day idle sweep of
 * `worktree-idle-sweep.ts` (card 3b4b54a4: ~35 worktrees a day, ~100 GB at steady state).
 *
 * WHEN A SESSION IS OVER FOR GOOD. Not at the end of a turn: a native sub-agent is
 * retired and its chat archived after EVERY turn, and `send_to_agent` reopens it for
 * 24 hours. So the candidates are only:
 *   - a sub-agent stopped, lost or retired for longer than the resume window
 *   (stopped, lost and retired all come back by `send_to_agent` for 24 hours, so all three wait the window out).
 *
 * HOW. A round every 30 minutes (`startSessionWorktreeReap`), never a reap per turn
 * end, and no synchronous git or lsof in the server: the facts are the idle sweep's own
 * (`collectIdleFacts`, async) with the clocks switched off, so every safety check is
 * the same one: HEAD unreadable means keep, nothing unpublished, no change or untracked
 * file, no ignored file of its own, no card in backlog / todo / in_progress / review,
 * and lsof LAST, right before `git worktree remove`.
 *
 * On top of that, three checks only this path needs: the folder must sit inside the
 * worktree root and its row must not be a `reuse` one (a registered project folder is
 * never ours to remove); no live session may own it, by PREFIX (a running or
 * still-resumable sub-agent, or an unarchived chat, whose cwd or project folder is
 * inside it, or any chat bound to it: its reopened turn would run in the main checkout); and it must be registered. After the removal the row is deleted (no chat is bound to it).
 * Processes working inside the folder (cwd) are stopped first, once every check passed.
 * The branch stays. The main checkout is never touched. A worktree that stays is
 * logged with the reason, and the idle sweep still covers it.
 */
import type { Database } from "bun:sqlite";
import { existsSync, realpathSync } from "node:fs";
import { isInsideDir } from "../lib/path-containment";
import { SUBAGENT_RESUME_WINDOW_MS } from "../lib/subagent-store";
import { worktreeRootDir } from "./worktree-root";
import {
  activeCardOver, idleSweepOffReason, listWorktreesAsync, openPathsProbeAsync, runIdleSweep, stopProcessesInside,
  type IdlePolicy, type SweepDeps,
} from "./worktree-idle-sweep";
import { execFile } from "node:child_process";

/** Both clocks at minus infinity: "idle long enough" is always true, every other check is untouched. */
const NO_WAIT: IdlePolicy = { removeAfterDays: Number.NEGATIVE_INFINITY, slimAfterHours: Number.NEGATIVE_INFINITY };

export const SESSION_REAP_INTERVAL_MS = 30 * 60_000;

export type SessionReapOutcome = { removed: true } | { removed: false; reason: string };

type Db = Pick<Database, "prepare">;

export interface SessionReapDeps {
  db: Db;
  now?: number;
  /** The folders that are Topics' own; default the live worktree root. */
  roots?: readonly string[];
  /** Overrides for tests; defaults are the idle sweep's own. */
  probeOpenPaths?: SweepDeps["probeOpenPaths"];
  /** Stops the processes working inside the folder before the last lsof; default `stopProcessesInside`. */
  stopInside?: SweepDeps["stopInside"];
  remove?: SweepDeps["remove"];
  ownIgnored?: SweepDeps["ownIgnored"];
  landedByPr?: SweepDeps["landedByPr"];
  env?: NodeJS.ProcessEnv;
  switchDir?: string;
  log?: (line: string) => void;
}

function topLevel(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 30_000 }, (err, out) => {
      resolve(err || !String(out).trim() ? null : String(out).trim());
    });
  });
}

function realOf(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

/** The states a sub-agent can still be resumed from for `SUBAGENT_RESUME_WINDOW_MS` after `ended_at` (`resumeVerdict`). */
const RESUMABLE_STATES = "('stopped', 'lost', 'retired')";

/**
 * The worktree paths of sessions that are over for good, deduplicated: sub-agents whose
 * resume window has run out (a `stopped`, `lost` or `retired` child can come back for 24 hours),
 * and only folders that still exist inside the worktree root, so a round never pays a git call
 * for a folder somebody already removed.
 *
 * An archived chat is NOT a candidate: its worktree row would have to go with the folder, and a
 * reopened chat without it would run in the main checkout.
 */
export function finishedSessionPaths(db: Db, now: number = Date.now(), roots: readonly string[] = [worktreeRootDir()]): string[] {
  const since = new Date(now - SUBAGENT_RESUME_WINDOW_MS).toISOString();
  const out = new Set<string>();
  const rootNames = roots.flatMap((r) => [r, realOf(r)]);
  try {
    const kids = db.prepare(`SELECT cwd FROM subagents WHERE cwd IS NOT NULL AND state IN ${RESUMABLE_STATES} AND ended_at < ?`).all(since) as Array<{ cwd: string }>;
    for (const k of kids) {
      if (rootNames.some((r) => isInsideDir(k.cwd, r) && k.cwd !== r) && existsSync(k.cwd)) out.add(k.cwd);
    }
  } catch { /* an older schema: nothing is a candidate */ }
  return [...out];
}

/** Why a live session still owns the worktree `w` (by prefix, not by exact path), or null when none does. */
function liveOwner(db: Db, rowId: string, names: readonly string[], now: number): string | null {
  const inside = (p: string | null | undefined) => !!p && names.some((n) => isInsideDir(p, n));
  try {
    const since = new Date(now - SUBAGENT_RESUME_WINDOW_MS).toISOString();
    const kids = db.prepare(`SELECT cwd FROM subagents WHERE cwd IS NOT NULL AND (state = 'running' OR (state IN ${RESUMABLE_STATES} AND ended_at >= ?))`).all(since) as Array<{ cwd: string }>;
    if (kids.some((k) => inside(k.cwd) || inside(realOf(k.cwd)))) return "live-subagent";
    // A topic bound to the worktree, archived or not, keeps it: without its row the chat, once reopened,
    // would run in the main checkout. A live chat also keeps what its project folder sits inside.
    const chats = db.prepare("SELECT worktree_id AS w, project_path AS p, COALESCE(archived, 0) AS a FROM topics").all() as Array<{ w: string | null; p: string | null; a: number }>;
    if (chats.some((c) => c.w === rowId)) return "bound-chat";
    if (chats.some((c) => !c.a && (inside(c.p) || inside(c.p ? realOf(c.p) : null)))) return "live-chat";
    return null;
  } catch {
    return "owner-probe-failed";
  }
}

function registryRow(db: Db, names: readonly string[]): { id?: string; mode?: string } | null {
  for (const n of names) {
    const r = db.prepare("SELECT id, mode FROM worktrees WHERE abs_path = ? LIMIT 1").get(n) as { id?: string; mode?: string } | null;
    if (r?.id) return r;
  }
  return null;
}

/** Reaps the worktree whose folder is (or contains) `cwd`, when it is safe. Never throws. */
export async function reapSessionWorktree(cwd: string, deps: SessionReapDeps): Promise<SessionReapOutcome> {
  const log = deps.log ?? (() => {});
  const keep = (reason: string): SessionReapOutcome => ({ removed: false, reason });
  try {
    const off = idleSweepOffReason(deps.env, deps.switchDir);
    if (off) return keep("off");
    const top = await topLevel(cwd);
    if (!top) return keep("not-a-worktree");
    const entry = (await listWorktreesAsync(top)).find((e) => e.path === top);
    if (!entry || entry.isMain) return keep("main-checkout");
    const names = [...new Set([top, realOf(top), entry.path])];
    const roots = (deps.roots ?? [worktreeRootDir()]).flatMap((r) => [r, realOf(r)]);
    if (!names.some((n) => roots.some((r) => isInsideDir(n, r) && n !== r))) return keep("outside-root");

    let row: { id?: string; mode?: string } | null;
    try { row = registryRow(deps.db, names); } catch { return keep("registry-unreadable"); }
    if (!row?.id) return keep("not-registered");
    if (row.mode === "reuse") return keep("reuse-row");
    const now = deps.now ?? Date.now();
    const owner = liveOwner(deps.db, row.id, names, now);
    if (owner) return keep(owner);

    const probe = deps.probeOpenPaths ?? openPathsProbeAsync;
    const report = await runIdleSweep([entry], {
      now,
      policy: NO_WAIT,
      apply: true,
      // The first decision does not need lsof: the sweep asks it LAST, right before the removal.
      openPaths: [],
      activeCardFor: activeCardOver(deps.db),
      landedByPr: deps.landedByPr,
      ownIgnored: deps.ownIgnored,
      probeOpenPaths: probe,
      stopInside: deps.stopInside ?? stopProcessesInside,
      // Kept worktrees are not slimmed here: that stays the idle sweep's job.
      slim: async () => ({ removed: [], bytes: 0, refused: [], errors: [] }),
      remove: deps.remove,
      env: deps.env,
      switchDir: deps.switchDir,
    });
    if (report.removed.count > 0) {
      try { deps.db.prepare("DELETE FROM worktrees WHERE id = ?").run(row.id); } catch { /* the GC clears a ghost row */ }
      log(`[worktree-reap] removed ${entry.path}, branch ${entry.branch ?? "(detached)"} kept`);
      return { removed: true };
    }
    if (report.flagged.length > 0) return keep("unpublished-commits");
    if (report.errors.length > 0) return keep(`error: ${report.errors[0].message}`);
    return keep(Object.keys(report.skipped)[0] ?? Object.keys(report.removalBlocked)[0] ?? "kept");
  } catch (err) {
    return keep(`error: ${(err as Error)?.message ?? String(err)}`);
  }
}

/** One round over the sessions that are over for good, one worktree at a time. */
export async function runSessionReapRound(deps: SessionReapDeps): Promise<{ removed: number; kept: number }> {
  let removed = 0;
  let kept = 0;
  const reasons: Record<string, number> = {};
  for (const path of finishedSessionPaths(deps.db, deps.now, deps.roots)) {
    const r = await reapSessionWorktree(path, deps);
    if (r.removed) removed++; else { kept++; reasons[r.reason] = (reasons[r.reason] ?? 0) + 1; }
  }
  // One line per round, not per folder: a kept worktree is told by its reason, in count.
  (deps.log ?? (() => {}))(`[worktree-reap] round: ${removed} removed, ${kept} kept${kept ? ` (${Object.entries(reasons).map(([k, v]) => `${k} ${v}`).join(", ")})` : ""}`);
  return { removed, kept };
}

/** The 30-minute round, first one after `firstDelayMs`; the timers never hold the process open. */
export function startSessionWorktreeReap(deps: SessionReapDeps, firstDelayMs: number, intervalMs: number = SESSION_REAP_INTERVAL_MS): () => void {
  let running = false;
  const round = () => {
    if (running) return;
    running = true;
    void runSessionReapRound(deps).catch(() => {}).finally(() => { running = false; });
  };
  const first = setTimeout(round, firstDelayMs);
  const every = setInterval(round, intervalMs);
  first.unref?.();
  every.unref?.();
  return () => { clearTimeout(first); clearInterval(every); };
}
