/**
 * THE ONE COUNTER OF WHAT A RESTART, A STOP OR A MIGRATION LEFT BEHIND.
 *
 * On 2026-11-28 capacity fell to 3 cards in flight and five real cases showed
 * it: a node 13 hours behind, cards stuck in `starting`, a PC read as off with
 * its heartbeat arriving, a migration that erased a section, work outside git
 * saved by chance. Each had been found by a person reading the board. This is
 * the same reading as a function, so that the bar (`scripts/prova-ciclo-di-vita`) allow-italian: script name
 * and the measure on the live database (`scripts/perdite.ts`) cannot disagree:
 * both call `countLosses`.
 *
 * Pure and read-only on purpose: it takes a database handle and a clock, writes
 * nothing, starts no timer and owns no table. "Cut turn" is not defined a
 * second time here; it is the boot sweep's own verdict (`resumeVerdict`, the
 * same rows `riprendiTurniInterrotti` reads), asked after the fact.
 *
 * The four counts, each with the ids that make it up:
 *   - cutTurns   a chat whose last turn carries an interruption of ours that
 *                the boot did not resume, older than `staleMin`;
 *   - stuckCards cards that no process owns: `starting` with no run and not
 *                launching, a card pinned to this machine with a chip and no
 *                turn, a done or review card still wearing `working`;
 *   - outbox     a queued delivery nobody drains, and a send a restart or a
 *                CLI deadline cut (`unknown`): waiting for its sent-folder
 *                check, or left by that check to a person;
 *   - idleSeats  a machine that is alive (fresh heartbeat) and yet gets no
 *                card: zero seats, or a breaker window still open. A wake
 *                window closed by the node's own beat is not one: the
 *                dispatcher sends cards there (`beatClosesWindow`).
 *
 * Besides the counts, `snapshotUncommitted` and `lostUncommitted` answer the
 * question of the land: after a step, is every uncommitted file of a folder
 * still somewhere (in the folder, in a commit, or in a land-carry ref)?
 */
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeCol } from "../../shared/message-blob";
import type { ContentBlock } from "../types";
import {
  answersPersonsMessage, cardHold, compactionCarriedOut, durableStopSince, lastRecentMessages, previousConversationRow,
  resumeVerdict, sessionHasOpenQuestion,
} from "./ripresa-boot";
import { isBackgroundNoticeRow } from "./background-notice";
import { isCloudBaseUrl } from "../providers/claude-cloud/node";
import { LAND_CARRY_PREFIX } from "../services/land-carry";
import { beatClosesWindow, nodeOwnBeat } from "../services/wake-breaker";

/** A machine whose heartbeat is younger than this is alive. */
export const ALIVE_HEARTBEAT_MS = 2 * 60_000;

export interface LossCount {
  count: number;
  /** What each lost thing is, one entry per unit: a session key, a card id, a delivery key, a machine id. */
  ids: string[];
}

export interface Losses {
  cutTurns: LossCount;
  stuckCards: LossCount;
  outbox: LossCount;
  idleSeats: LossCount;
  /** The sum of the four counts. */
  total: number;
}

export interface LossOptions {
  /** Nothing younger than this is a loss: a boot or a launch may still be on it. */
  staleMin: number;
  /** The row of this machine in `machines`: cards pinned to it are local cards. */
  localMachineId?: string | null;
  /** The wake/hang breakers file (`node-breakers.json`); absent = no breaker is read. */
  breakersFile?: string;
}

const count = (ids: string[]): LossCount => ({ count: ids.length, ids });

/** SQLite's `datetime('now')` has no zone and is UTC; ISO strings already carry theirs. */
export function parseDbTime(value: unknown): number {
  if (typeof value !== "string" || !value) return NaN;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`;
  return Date.parse(iso);
}

function tableExists(db: Pick<Database, "query">, name: string): boolean {
  return db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;
}

function olderThan(value: unknown, nowMs: number, staleMin: number): boolean {
  const at = parseDbTime(value);
  return Number.isFinite(at) && nowMs - at >= staleMin * 60_000;
}

function cutTurnsOf(db: Database, nowMs: number, opts: LossOptions): string[] {
  const topics = new Map<string, { id: string; archived: number }>();
  for (const t of db.query("SELECT id, session_key AS sk, archived FROM topics WHERE session_key IS NOT NULL").all() as Array<{ id: string; sk: string; archived: number }>) {
    topics.set(t.sk, { id: t.id, archived: t.archived });
  }
  const lost: string[] = [];
  // The window is cut on the caller's clock, the same one `olderThan` reads.
  for (const found of lastRecentMessages(db, nowMs)) {
    // The row the sweep judges: a background notice is not the chat's last word.
    let blocks = parseBlocks(found.blocks);
    const row = isBackgroundNoticeRow(blocks) ? previousConversationRow(db, found) : found;
    if (!row || (row.ruolo !== "assistant" && row.ruolo !== "user")) continue;
    if (row !== found) blocks = parseBlocks(row.blocks);
    const topic = topics.get(row.sk);
    if (!topic || topic.archived) continue;
    if (!olderThan(row.ts, nowMs, opts.staleMin)) continue;
    const card = cardHold(db, topic.id);
    // Attempts at 0: a chain that hit its cap said so in the chat, and that
    // notice is the chat's last row, not an interruption.
    const verdict = resumeVerdict({
      sessionKey: row.sk, ruolo: row.ruolo, blocks, timestampMs: Date.parse(row.ts), attempts: 0,
      boundToCard: card.bound, cardLanded: card.landed, cardInProgress: card.inProgress,
      answersMessage: answersPersonsMessage(db, row.sk, row.id),
      // What the sweep also reads for the person's own message: their Stop, a
      // /compact the CLI carried out. Without a live process to ask, the
      // durable traces are all there is.
      ...(row.ruolo === "user"
        ? { lastTurnEnd: durableStopSince(db, row.sk, row.ts) ?? null, compacted: compactionCarriedOut(db, row.sk, row.id) }
        : {}),
      openQuestion: sessionHasOpenQuestion(db, row.sk),
    }, nowMs);
    // `unanswered` is the person's message the boot found with no answer at all:
    // it writes a notice and resends. Still standing here means it did not.
    if (verdict === "resend" || verdict === "unanswered") lost.push(row.sk);
  }
  return lost;
}

function parseBlocks(raw: unknown): ContentBlock[] | null {
  try { return JSON.parse(decodeCol(raw) ?? "null") as ContentBlock[] | null; } catch { return null; }
}

function stuckCardsOf(db: Database, nowMs: number, opts: LossOptions): string[] {
  const ids = new Set<string>();
  const since = (t: { in_progress_at: string | null; updated_at: string }) => t.in_progress_at ?? t.updated_at;
  type Row = { id: string; in_progress_at: string | null; updated_at: string };

  // A claim writes `starting` and the launch enters `launching` in the same
  // tick: a card still `starting` with no open run, past the grace, is one
  // that nobody launches.
  for (const t of db.query(
    `SELECT id, in_progress_at, updated_at FROM tasks
      WHERE status = 'in_progress' AND archived = 0 AND dispatch_state = 'starting' AND node_run_open = 0`,
  ).all() as Row[]) {
    if (olderThan(since(t), nowMs, opts.staleMin)) ids.add(t.id);
  }

  // A card pinned to this machine with a chip, and no turn open on its chat.
  if (opts.localMachineId) {
    for (const t of db.query(
      `SELECT t.id, t.in_progress_at, t.updated_at FROM tasks t
        WHERE t.status = 'in_progress' AND t.archived = 0 AND t.machine_id = ?
          AND t.dispatch_state IN ('queued', 'starting', 'working')
          AND NOT EXISTS (
            SELECT 1 FROM topics p JOIN messages m ON m.session_key = p.session_key
             WHERE p.id = t.assigned_topic_id AND m.partial = 1)`,
    ).all(opts.localMachineId) as Row[]) {
      if (olderThan(since(t), nowMs, opts.staleMin)) ids.add(t.id);
    }
  }

  // A card that left the work still wearing the work chip.
  for (const t of db.query(
    `SELECT id, in_progress_at, updated_at FROM tasks
      WHERE status IN ('done', 'review') AND archived = 0 AND dispatch_state = 'working'`,
  ).all() as Row[]) {
    if (olderThan(t.updated_at, nowMs, opts.staleMin)) ids.add(t.id);
  }
  return [...ids];
}

function outboxOf(db: Database, nowMs: number, opts: LossOptions): string[] {
  const ids: string[] = [];
  if (tableExists(db, "pending_deliveries")) {
    for (const r of db.query("SELECT task_id, created_at FROM pending_deliveries").all() as Array<{ task_id: string; created_at: string }>) {
      if (olderThan(r.created_at, nowMs, opts.staleMin)) ids.push(`pending:${r.task_id}`);
    }
  }
  if (tableExists(db, "deliveries")) {
    // THE ROWS A RESTART CUT AND NOBODY WILL RETRY. The register (`schedule/deliver/registry.ts`)
    // writes `delivering` before the adapter is called, and the boot rewrites every `delivering`
    // row to `unknown` ("it may have gone out"). A job outcome stays there for a person; a mail
    // is checked against the sent folder after a wait and moves on by itself when the folder
    // proves it (`routes/outbound-mail-send.ts`). Counted while it is `unknown` all the same:
    // during the wait it is not done yet, and a mail the folder could not prove (an Exchange
    // copy missing, the same subject with another text) is an honest step left to a person.
    // `pending` is NOT a loss: it is a mail waiting for the person's yes,
    // kept across restarts on purpose and answered through its question. `delivering` is a
    // send in flight (the boot has not judged it yet, or it is running now), and the
    // finished states went out or were refused with a reason.
    for (const r of db.query("SELECT key, created_at, updated_at FROM deliveries WHERE state = 'unknown'").all() as Array<{ key: string; created_at: string; updated_at: string | null }>) {
      if (olderThan(r.updated_at ?? r.created_at, nowMs, opts.staleMin)) ids.push(`delivery:${r.key}`);
    }
  }
  return ids;
}

interface MachineRow { id: string; slots: number | null; last_heartbeat_at: string; base_url: string | null }

/**
 * Machine ids with a breaker window still open, from the breakers file. The wake
 * section yields to the node's own beat exactly as the dispatcher's breaker does;
 * the hang section answers to its timer only (no liveness is wired to it).
 */
function openBreakers(file: string | undefined, nowMs: number, machines: Map<string, MachineRow>): Set<string> {
  const open = new Set<string>();
  if (!file || !existsSync(file)) return open;
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, "utf8")); } catch { return open; }
  if (!parsed || typeof parsed !== "object") return open;
  for (const [name, section] of Object.entries(parsed as Record<string, unknown>)) {
    if (!section || typeof section !== "object") continue;
    for (const [machineId, raw] of Object.entries(section as Record<string, unknown>)) {
      const state = raw as { openUntil?: unknown; lastFailureAt?: unknown } | null;
      if (typeof state?.openUntil !== "number" || state.openUntil <= nowMs) continue;
      const row = machines.get(machineId);
      if (name === "wake" && row) {
        const beat = nodeOwnBeat({ baseUrl: row.base_url, lastHeartbeatAt: row.last_heartbeat_at }, isCloudBaseUrl);
        // Same default as the breaker's own file read: no `lastFailureAt` reads as 0.
        const lastFailureAt = typeof state.lastFailureAt === "number" ? state.lastFailureAt : 0;
        if (beatClosesWindow(lastFailureAt, beat, nowMs)) continue;
      }
      open.add(machineId);
    }
  }
  return open;
}

function idleSeatsOf(db: Database, nowMs: number, opts: LossOptions): string[] {
  const online = db.query("SELECT id, slots, last_heartbeat_at, base_url FROM machines WHERE status = 'online'").all() as MachineRow[];
  const breakers = openBreakers(opts.breakersFile, nowMs, new Map(online.map((m) => [m.id, m])));
  const ids: string[] = [];
  for (const m of online) {
    const beat = parseDbTime(m.last_heartbeat_at);
    if (!Number.isFinite(beat) || nowMs - beat > ALIVE_HEARTBEAT_MS) continue;
    if (m.slots === 0 || breakers.has(m.id)) ids.push(m.id);
  }
  return ids;
}

/** Everything the lifecycle may have lost, read from the database alone. */
export function countLosses(db: Database, nowMs: number, opts: LossOptions): Losses {
  const cutTurns = count(cutTurnsOf(db, nowMs, opts));
  const stuckCards = count(stuckCardsOf(db, nowMs, opts));
  const outbox = count(outboxOf(db, nowMs, opts));
  const idleSeats = count(idleSeatsOf(db, nowMs, opts));
  return { cutTurns, stuckCards, outbox, idleSeats, total: cutTurns.count + stuckCards.count + outbox.count + idleSeats.count };
}

// ───────────────────────── uncommitted work of a folder ─────────────────────────

function git(dir: string, args: string[], input?: string): { ok: boolean; out: string } {
  // A deadline like every external process of the server (`spawn-deadline-scan.test.ts`):
  // a git that does not answer is a snapshot that is not ok, never a frozen caller.
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
  return { ok: r.status === 0, out: r.stdout ?? "" };
}

/** Blob hash of each path as it is on disk now (`git hash-object`); a path that is gone has none. */
function hashesOf(dir: string, paths: string[]): Map<string, string> {
  const hashes = new Map<string, string>();
  const present = paths.filter((p) => existsSync(join(dir, p)));
  if (present.length === 0) return hashes;
  const r = git(dir, ["hash-object", "--stdin-paths"], present.join("\n") + "\n");
  if (!r.ok) throw new Error(`git hash-object failed in ${dir}`);
  const lines = r.out.split("\n").filter(Boolean);
  present.forEach((p, i) => { if (lines[i]) hashes.set(p, lines[i]!); });
  return hashes;
}

/**
 * The uncommitted work of a folder: path -> blob hash of what is on disk, for
 * every file that is modified, staged or untracked and not ignored. A deleted
 * file has no content to lose and is left out.
 */
export function snapshotUncommitted(dir: string): Map<string, string> {
  const status = git(dir, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
  if (!status.ok) throw new Error(`git status failed in ${dir}`);
  const paths: string[] = [];
  for (const entry of status.out.split("\0")) {
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
  }
  return hashesOf(dir, paths);
}

/**
 * The paths of `snapshot` whose content is no longer anywhere: not on disk as
 * it was, not in a commit reachable from a branch, a tag or HEAD, and not in a
 * land-carry ref. The shared stash is deliberately not a place.
 */
export function lostUncommitted(snapshot: Map<string, string>, dir: string): string[] {
  const now = hashesOf(dir, [...snapshot.keys()]);
  const refs = ["HEAD"];
  for (const prefix of ["refs/heads", "refs/remotes", "refs/tags", LAND_CARRY_PREFIX.replace(/\/$/, "")]) {
    for (const ref of git(dir, ["for-each-ref", "--format=%(refname)", prefix]).out.split("\n").filter(Boolean)) refs.push(ref);
  }
  const lost: string[] = [];
  for (const [path, hash] of snapshot) {
    if (now.get(path) === hash) continue;
    if (!keptInCommit(dir, refs, path, hash)) lost.push(path);
  }
  return lost;
}

function keptInCommit(dir: string, refs: string[], path: string, hash: string): boolean {
  const commits = git(dir, ["log", "--format=%H", ...refs, "--", path]).out.split("\n").filter(Boolean);
  for (const commit of commits) {
    const blob = git(dir, ["rev-parse", "--verify", "--quiet", `${commit}:${path}`]);
    if (blob.ok && blob.out.trim() === hash) return true;
  }
  return false;
}
