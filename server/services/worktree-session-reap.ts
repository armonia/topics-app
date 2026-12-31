/**
 * Release worktrees of completed sub-agents and user-archived chats without waiting
 * for the idle sweep. Sub-agents retain the full resume window. Archived chats
 * retain their registry binding and Git ref so reopening can restore the checkout.
 * The idle sweep's Git and process checks still apply to every candidate.
 */
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isInsideDir } from "../../scripts/lib/bundle/path-containment";
import { SUBAGENT_RESUME_WINDOW_MS } from "../lib/subagent-store";
import { worktreeRootDir } from "./worktree-root";
import {
  ACTIVE_CARD_STATUSES, activeCardOver, idleSweepOffReason, listWorktreesAsync, openPathsProbeAsync, runIdleSweep, stopProcessesInside,
  type IdlePolicy, type SweepDeps, type SweepReport, type WorktreeEntry,
} from "./worktree-idle-sweep";
import { execFile } from "node:child_process";
import { PERSON_ARCHIVE_REASONS } from "../lib/wake-adoption";
import { beginArchivedWorktreeRemoval } from "./archived-worktree";
import type { CleanupGate } from "./cleanup-gate";
import { lockedByTopics, readLockOffDisk, worktreeAdminDir } from "./worktree-owner";

/** Both clocks at minus infinity: "idle long enough" is always true, every other check is untouched. */
const NO_WAIT: IdlePolicy = { removeAfterDays: Number.NEGATIVE_INFINITY, slimAfterHours: Number.NEGATIVE_INFINITY };

export const SESSION_REAP_INTERVAL_MS = 30 * 60_000;

export type SessionReapOutcome = { removed: true } | { removed: false; reason: string };

type Db = Pick<Database, "prepare">;

export interface SessionReapDeps {
  db: Db;
  chatActive?: (sessionKey: string) => boolean;
  /** The cleanup only lists: nothing is removed and no process is stopped. Asked for every folder. */
  listOnly: () => boolean;
  /** The cleanup gate (`cleanup-gate.ts`): asked before each folder; the round leaves its report there. */
  gate?: CleanupGate;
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
  /**
   * The nightly round's rules, over the reap's: wait the idle policy, never stop a
   * process, and after that wait any archived chat lets go (reopening restores it).
   */
  night?: { policy: IdlePolicy; apply: boolean; openPaths: readonly string[] | null; removed: (report: SweepReport) => void };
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
const ARCHIVE_REASONS_SQL = PERSON_ARCHIVE_REASONS.map(() => "?").join(", ");
const OPEN_CARD_STATUSES = [...ACTIVE_CARD_STATUSES];

/** Existing managed paths of expired sub-agents and user-archived, worktree-bound chats. */
export function finishedSessionPaths(db: Db, now: number = Date.now(), roots: readonly string[] = [worktreeRootDir()]): string[] {
  const since = new Date(now - SUBAGENT_RESUME_WINDOW_MS).toISOString();
  const out = new Set<string>();
  const rootNames = roots.flatMap((r) => [r, realOf(r)]);
  const add = (path: string) => {
    if (rootNames.some((r) => isInsideDir(path, r) && path !== r) && existsSync(path)) out.add(path);
  };
  try {
    const kids = db.prepare(`SELECT cwd FROM subagents WHERE cwd IS NOT NULL AND state IN ${RESUMABLE_STATES} AND ended_at < ?`).all(since) as Array<{ cwd: string }>;
    for (const k of kids) add(k.cwd);
    const chats = db.prepare(`
      SELECT DISTINCT w.abs_path AS path FROM retirements AS r
      JOIN topics AS t ON r.kind = 'topic' AND r.ref_id = t.id
      JOIN worktrees AS w ON w.id = t.worktree_id
      WHERE t.archived = 1 AND r.reason IN (${ARCHIVE_REASONS_SQL})
        AND w.mode <> 'reuse' AND w.archived_checkout_ref IS NULL
    `).all(...PERSON_ARCHIVE_REASONS) as Array<{ path: string }>;
    for (const chat of chats) add(chat.path);
  } catch { /* an older schema cannot supply the missing candidates */ }
  return [...out];
}

/**
 * SQL matching a column equal to, or inside, any of the folder names: an equality plus a range on
 * `name/` .. `name0` ("0" is the character after "/"), both served by the column's index.
 * A path that only reaches the folder through a symlink alias is matched through `names`
 * (the real path is one of them).
 */
export function underPaths(column: string, names: readonly string[]): { sql: string; args: string[] } {
  // A Windows path uses "\\" and compares case-insensitively: the range would miss it, so keep every row.
  if (names.some((n) => /^[A-Za-z]:|\\/.test(n))) return { sql: "1 = 1", args: [] };
  const parts: string[] = [];
  const args: string[] = [];
  for (const n of names) {
    const dir = n.replace(/\/+$/, "");
    parts.push(`${column} = ? OR (${column} >= ? AND ${column} < ?)`);
    args.push(dir, `${dir}/`, `${dir}0`);
  }
  return { sql: parts.map((x) => `(${x})`).join(" OR "), args };
}

type Owners = { reason: string | null; bound: boolean };

export function sessionOwners(deps: Pick<SessionReapDeps, "db" | "chatActive" | "night">, rowId: string, names: readonly string[], now: number): Owners {
  const keep = (reason: string): Owners => ({ reason, bound: false });
  const inside = (p: string | null) => p !== null && names.some((n) => isInsideDir(p, n) || isInsideDir(realOf(p), n));
  try {
    const since = new Date(now - SUBAGENT_RESUME_WINDOW_MS).toISOString();
    // Only rows under this folder (indexed range), not every live row: the old full scan ran once per worktree.
    const kidsIn = underPaths("cwd", names);
    const kids = deps.db.prepare(`SELECT cwd FROM subagents WHERE cwd IS NOT NULL AND (state = 'running' OR (state IN ${RESUMABLE_STATES} AND ended_at >= ?)) AND (${kidsIn.sql})`).all(since, ...kidsIn.args) as Array<{ cwd: string }>;
    if (kids.some((k) => inside(k.cwd))) return keep("live-subagent");
    const chatsIn = underPaths("t.project_path", names);
    const chats = deps.db.prepare(`
      SELECT t.worktree_id AS worktreeId, t.project_path AS path, t.archived, t.session_key AS sessionKey,
        r.reason, EXISTS (SELECT 1 FROM subagents AS s WHERE s.session_key = t.session_key) AS child
      FROM topics AS t LEFT JOIN retirements AS r ON r.kind = 'topic' AND r.ref_id = t.id
      WHERE t.worktree_id = ? OR ${chatsIn.sql}
    `).all(rowId, ...chatsIn.args) as Array<{ worktreeId: string | null; path: string | null; archived: number; sessionKey: string | null; reason: string | null; child: number }>;
    let bound = false;
    for (const chat of chats) {
      const linked = chat.worktreeId === rowId;
      if (!linked && !inside(chat.path)) continue;
      if (!chat.archived || (chat.sessionKey && deps.chatActive?.(chat.sessionKey))) {
        return keep(linked ? "bound-chat" : "live-chat");
      }
      if (!linked) {
        if (!chat.child && !chat.worktreeId) return keep("bound-chat");
        continue;
      }
      if (!deps.night && !chat.child && !PERSON_ARCHIVE_REASONS.some((reason) => reason === chat.reason)) return keep("bound-chat");
      bound = true;
    }
    return { reason: null, bound };
  } catch {
    return keep("owner-probe-failed");
  }
}

function registryRow(db: Db, names: readonly string[]): { id?: string; mode?: string; archivedRef?: string } | null {
  for (const n of names) {
    const row = db.prepare("SELECT id, mode, archived_checkout_ref AS archivedRef FROM worktrees WHERE abs_path = ? LIMIT 1").get(n) as {
      id?: string; mode?: string; archivedRef?: string;
    } | null;
    if (row?.id) return row;
  }
  return null;
}

function checkoutRef(path: string): string | null {
  const admin = worktreeAdminDir(path);
  if (!admin) return null;
  try {
    const head = readFileSync(join(admin, "HEAD"), "utf8").trim();
    if (head.startsWith("ref: refs/heads/")) return head.slice("ref: ".length);
    return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ? head : null;
  } catch {
    return null;
  }
}

/** Reaps the worktree whose folder is (or contains) `cwd`, when it is safe. Never throws. */
export async function reapSessionWorktree(cwd: string, deps: SessionReapDeps): Promise<SessionReapOutcome> {
  const keep = (reason: string): SessionReapOutcome => ({ removed: false, reason });
  try {
    const off = idleSweepOffReason(deps.env, deps.switchDir);
    if (off) return keep("off");
    if (deps.listOnly?.() !== false) return keep("list-only");
    const top = await topLevel(cwd);
    if (!top) return keep("not-a-worktree");
    const entry = (await listWorktreesAsync(top)).find((e) => e.path === top);
    if (!entry || entry.isMain) return keep("main-checkout");
    const names = [...new Set([top, realOf(top), entry.path])];
    const roots = (deps.roots ?? [worktreeRootDir()]).flatMap((r) => [r, realOf(r)]);
    if (!names.some((n) => roots.some((r) => isInsideDir(n, r) && n !== r))) return keep("outside-root");

    let row: ReturnType<typeof registryRow>;
    try { row = registryRow(deps.db, names); } catch { return keep("registry-unreadable"); }
    if (!row?.id) return keep("not-registered");
    if (row.mode === "reuse") return keep("reuse-row");
    if (row.archivedRef) return keep("archived-checkout");
    const rowId = row.id;
    const now = deps.now ?? Date.now();
    const owners = sessionOwners(deps, rowId, names, now);
    if (owners.reason) return keep(owners.reason);
    const archiveRef = checkoutRef(top);
    const branchRef = entry.branch ? `refs/heads/${entry.branch}` : null;
    if (!archiveRef || (archiveRef.startsWith("refs/heads/") ? archiveRef : null) !== branchRef) {
      return keep("archive-ref-unreadable");
    }
    const findActiveCard = activeCardOver(deps.db);
    const linkedCard = deps.db.prepare(`
      SELECT tasks.id FROM tasks JOIN topics ON topics.id = tasks.assigned_topic_id
      WHERE topics.worktree_id = ? AND COALESCE(tasks.archived, 0) = 0
        AND tasks.status IN (${OPEN_CARD_STATUSES.map(() => "?").join(", ")})
      LIMIT 1
    `);
    const activeCardFor = (path: string, branch: string | null) => {
      const card = linkedCard.get(rowId, ...OPEN_CARD_STATUSES) as { id: string } | null;
      return card?.id ?? findActiveCard(path, branch);
    };
    let lateKeep: string | null = null;
    let finishArchive: ((removed: boolean) => void) | undefined;
    const recheck = () => {
      const current = sessionOwners(deps, rowId, names, deps.now ?? Date.now());
      const reason = current.reason
        ?? (checkoutRef(top) !== archiveRef ? "checkout-ref-changed" : null)
        ?? (activeCardFor(entry.path, entry.branch) !== null ? "active-card-or-unknown" : null);
      return { ...current, reason };
    };

    const probe = deps.probeOpenPaths ?? openPathsProbeAsync;
    const report = await runIdleSweep([entry], {
      now,
      policy: deps.night?.policy ?? NO_WAIT,
      apply: deps.night?.apply ?? true,
      listOnly: deps.listOnly,
      gate: deps.gate,
      // The first decision does not need lsof: the sweep asks it LAST, right before the removal.
      openPaths: deps.night ? deps.night.openPaths : [],
      activeCardFor,
      unlockTopicsLocks: true,
      beforeRemove: () => {
        if (lateKeep) return false;
        const current = recheck();
        if (current.reason) { lateKeep = current.reason; return false; }
        if (!current.bound) return true;
        finishArchive = beginArchivedWorktreeRemoval(deps.db, rowId, archiveRef);
        return true;
      },
      landedByPr: deps.landedByPr,
      ownIgnored: deps.ownIgnored,
      probeOpenPaths: probe,
      stopInside: async (inside) => {
        lateKeep = recheck().reason;
        if (!lateKeep && !deps.night) await (deps.stopInside ?? stopProcessesInside)(inside);
      },
      // Kept worktrees are not slimmed here: that stays the idle sweep's job.
      slim: async () => ({ removed: [], bytes: 0, refused: [], errors: [] }),
      remove: deps.remove,
      env: deps.env,
      switchDir: deps.switchDir,
    });
    finishArchive?.(report.removed.count > 0);
    if (report.removed.count > 0) {
      deps.night?.removed(report);
      // A dry run touched nothing: the row stays.
      if (deps.night && !deps.night.apply) return { removed: true };
      if (!finishArchive) {
        try { deps.db.prepare("DELETE FROM worktrees WHERE id = ?").run(rowId); } catch { /* the GC clears a ghost row */ }
      }
      return { removed: true };
    }
    if (lateKeep) return keep(lateKeep);
    if (report.unsaved?.length) return keep(report.unsaved[0]!.reason);
    if (report.flagged.length > 0) return keep("unpublished-commits");
    if (report.errors.length > 0) return keep(`error: ${report.errors[0].message}`);
    return keep(Object.keys(report.skipped)[0] ?? Object.keys(report.removalBlocked)[0] ?? "kept");
  } catch (err) {
    return keep(`error: ${(err as Error)?.message ?? String(err)}`);
  }
}

/**
 * The nightly round: the idle sweep over every worktree, then the ones it left
 * "locked" by Topics, through the same ownership checks as the reap after the idle wait.
 *
 * @knipignore used by scripts/worktree-orphans.ts, outside the production graph
 * @covers WORKTREE-20
 */
export async function runNightSweep(
  entries: readonly WorktreeEntry[],
  sweep: SweepDeps,
  owners: Pick<SessionReapDeps, "db" | "roots">,
): Promise<SweepReport> {
  const report = await runIdleSweep(entries, sweep);
  if (report.off) return report;
  const log = sweep.log ?? (() => {});
  for (const e of entries) {
    const lock = e.locked && !e.isMain ? readLockOffDisk(e.path) : null;
    if (!lock || !lockedByTopics(lock)) continue;
    const outcome = await reapSessionWorktree(e.path, {
      ...owners,
      listOnly: sweep.listOnly,
      gate: sweep.gate,
      now: sweep.now,
      probeOpenPaths: sweep.probeOpenPaths,
      remove: sweep.remove,
      ownIgnored: sweep.ownIgnored,
      landedByPr: sweep.landedByPr,
      env: sweep.env,
      switchDir: sweep.switchDir,
      night: {
        policy: sweep.policy,
        apply: sweep.apply,
        openPaths: sweep.openPaths,
        removed: (r) => {
          report.skipped.locked = (report.skipped.locked ?? 1) - 1;
          report.removed.count += r.removed.count;
          report.removed.bytes += r.removed.bytes;
          report.removed.paths.push(...r.removed.paths);
          report.freedBytes += r.removed.bytes;
          log(`${sweep.apply ? "removed" : "would remove"} ${e.path}: locked by Topics, its work is over`);
        },
      },
    });
    if (outcome.removed) continue;
    if (outcome.reason.startsWith("error: ")) report.errors.push({ path: e.path, message: outcome.reason.slice(7) });
    else log(`kept locked ${e.path}: ${outcome.reason}`);
  }
  report.finishedAt = new Date().toISOString();
  return report;
}

/** One round over the sessions that are over for good, one worktree at a time. */
export async function runSessionReapRound(deps: SessionReapDeps): Promise<{ removed: number; kept: number }> {
  let removed = 0;
  let kept = 0;
  const reasons: Record<string, number> = {};
  const folders: Array<{ path: string; reason: string }> = [];
  deps.gate?.begin();
  for (const path of finishedSessionPaths(deps.db, deps.now, deps.roots)) {
    const r = await reapSessionWorktree(path, deps);
    if (r.removed) removed++; else { kept++; reasons[r.reason] = (reasons[r.reason] ?? 0) + 1; folders.push({ path, reason: r.reason }); }
  }
  await deps.gate?.report(reasons, folders);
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
