/**
 * A CHAT THAT SAID IT IS DONE GETS ARCHIVED (card 5bf179ea).
 *
 * Whoever opens a session closes it, but a chat that ended with "you can close
 * this" and then sat open for days is a leak nobody sees. The words are the
 * install's own (`finishedSessionPhrases`: unset = the defaults, `off` = never): what a chat says to
 * announce the end is a convention of whoever writes the prompts, not of the
 * product. Whether it said so, and whether anything is still pending, is the
 * chat's close verdict (`server/close-state/service.ts`): only an explicit one
 * counts here, and only when the chat is quiet: nothing after it (any row, a user message, a
 * command or child-agent notice, even undated, restarts the wait), no turn
 * running, no background work or open todo (`isLive`). A chat still working is skipped and tried
 * again on the next pass.
 *
 * The decision is pure; the sweep reads the topics whose LAST message is an
 * assistant reply (a user message after it means the chat went on) and archives
 * through the injected `archive`, the same full archive the sidebar uses.
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { existsSync } from "node:fs";
import { deriveToolDetail } from "../../shared/tool-detail";
import type { TopicVerdict } from "../close-state/service";
import type { GitRunner } from "./own-commits";
import { realDirtPaths } from "./worktree-junk";
import type { GitRunner } from "./own-commits";
import { realDirtPaths } from "./worktree-junk";

/** How long a finished chat must sit untouched before it is archived. */
export const FINISHED_IDLE_MS = 30 * 60_000;

export interface FinishedCandidate {
  topicId: string;
  sessionKey: string;
  /** Text of the last message of the chat, which must be an assistant one. */
  lastText: string;
  /** ISO time of that message. */
  lastAt: string;
}

/** What the close verdict says of a chat (`server/close-state/service.ts`). */
export type ArchiveVerdict = Pick<TopicVerdict, "archivable">;

/**
 * The topics to archive now: the last word is an assistant one, somebody SAID the
 * chat is done (declaration or phrase) as its very end, nothing is pending, the
 * end-of-work turn of the install's hook is finished, and it is old enough. A chat that is merely quiet gets the button, never this.
 */
export function pickFinished(
  candidates: readonly FinishedCandidate[],
  verdicts: ReadonlyMap<string, ArchiveVerdict>,
  now: number,
  idleMs: number = FINISHED_IDLE_MS,
): string[] {
  const out: string[] = [];
  for (const c of candidates) {
    const at = Date.parse(c.lastAt);
    if (!Number.isFinite(at) || now - at < idleMs || !c.lastText.trim()) continue;
    if (verdicts.get(c.topicId)?.archivable) out.push(c.topicId);
  }
  return out;
}

/** Open topics whose last message (by sort order, then time) is an assistant one.
 * MAX(sort_order) from the covering `idx_messages_session_order`, then the
 * tie-break sorts only the rows at that sort_order (sorting the whole session
 * per topic cost 63 ms on SQLite 3.54). The old
 * NOT EXISTS rescanned the whole session for every assistant message
 * (quadratic, up to 2.4 s on the main thread). Ties on sort_order break the
 * same way: a NULL timestamp counts as latest, then later timestamp, then
 * higher rowid. */
export const LAST_ASSISTANT_SQL = `SELECT t.id AS topicId, t.session_key AS sessionKey, m.content AS lastText, m.timestamp AS lastAt
       FROM topics t JOIN messages m ON m.rowid = (
              SELECT n.rowid FROM messages n WHERE n.session_key = t.session_key
                 AND n.sort_order = (SELECT MAX(x.sort_order) FROM messages x WHERE x.session_key = t.session_key)
               ORDER BY n.timestamp IS NULL DESC, n.timestamp DESC, n.rowid DESC LIMIT 1)
      WHERE t.archived = 0 AND m.role = 'assistant'`;

export function lastAssistantMessages(db: Database): FinishedCandidate[] {
  const rows = db.query(LAST_ASSISTANT_SQL).all() as Array<{ topicId: string; sessionKey: string; lastText: string | null; lastAt: string | null }>;
  return rows.map((r) => ({ topicId: r.topicId, sessionKey: r.sessionKey, lastText: r.lastText ?? "", lastAt: r.lastAt ?? "" }));
}

/** What the server knows of a session's live work, one probe per source. */
export interface LiveProbes {
  turnRunning: (sessionKey: string) => boolean;
  /** A CLI background task (Agent, Bash, Monitor) not concluded, running or with a wake queued. */
  cliBackground: (sessionKey: string) => boolean;
  /** A `spawn_agent` child not concluded, running or with a result still to deliver. */
  childAgent: (sessionKey: string) => boolean;
  /** Any `run_command` process of the session still on, whenever it started. */
  commandRunning: (sessionKey: string) => boolean;
  /** The session's latest todo list still has a pending or in-progress item. */
  openTodos: (sessionKey: string) => boolean;
}

/** True while the session still works: see `FinishedArchiveDeps.isLive`. */
export function sessionIsLive(probes: LiveProbes, sessionKey: string): boolean {
  return probes.turnRunning(sessionKey)
    || probes.cliBackground(sessionKey)
    || probes.childAgent(sessionKey)
    || probes.commandRunning(sessionKey)
    || probes.openTodos(sessionKey);
}

/** The session's latest whole todo list (TodoWrite) has an item not completed. */
export function hasOpenTodos(db: Database, sessionKey: string): boolean {
  const rows = db.query(
    `SELECT tool_calls FROM messages WHERE session_key = ? AND tool_calls IS NOT NULL
        AND (lower(tool_calls) LIKE '%"name":"todowrite"%' OR lower(tool_calls) LIKE '%"name":"todo_write"%')
      ORDER BY sort_order DESC, rowid DESC LIMIT 1`,
  ).all(sessionKey) as Array<{ tool_calls: string }>;
  if (rows.length === 0) return false;
  let calls: Array<{ name?: string; args?: Record<string, unknown> }> = [];
  try { calls = JSON.parse(rows[0]!.tool_calls); } catch { return false; }
  const todo = calls.filter((c) => /^todo_?write$/i.test(c.name ?? "")).at(-1);
  if (!todo) return false;
  const detail = deriveToolDetail(todo.name!, todo.args);
  return detail.type === "todo" && detail.items.some((i) => i.status !== "completed");
}

/**
 * The sessions, among the chats about to be archived, whose own checkout still
 * holds uncommitted work. A chat with no checkout of its own works in the shared
 * project folder, where a change cannot be told to be its own: not read.
 * A git that does not answer counts as unsaved.
 */
export async function sessionsWithUnsavedWork(
  db: Database,
  verdicts: ReadonlyMap<string, ArchiveVerdict>,
  git: GitRunner,
): Promise<Set<string>> {
  const rows = db.query(
    "SELECT t.id AS topicId, t.session_key AS sessionKey, w.abs_path AS path FROM topics t JOIN worktrees w ON w.id = t.worktree_id WHERE t.archived = 0",
  ).all() as Array<{ topicId: string; sessionKey: string; path: string }>;
  const unsaved = new Set<string>();
  for (const row of rows) {
    // A folder that is gone holds nothing to lose.
    if (!verdicts.get(row.topicId)?.archivable || !existsSync(row.path)) continue;
    const status = await git(row.path, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"]).catch(() => null);
    if (status?.code !== 0 || realDirtPaths(status.stdout).length > 0) unsaved.add(row.sessionKey);
  }
  return unsaved;
}

/**
 * The sessions, among the chats about to be archived, whose own checkout still
 * holds uncommitted work. A chat with no checkout of its own works in the shared
 * project folder, where a change cannot be told to be its own: not read.
 * A git that does not answer counts as unsaved.
 */
export async function sessionsWithUnsavedWork(
  db: Database,
  verdicts: ReadonlyMap<string, ArchiveVerdict>,
  git: GitRunner,
): Promise<Set<string>> {
  const rows = db.query(
    "SELECT t.id AS topicId, t.session_key AS sessionKey, w.abs_path AS path FROM topics t JOIN worktrees w ON w.id = t.worktree_id WHERE t.archived = 0",
  ).all() as Array<{ topicId: string; sessionKey: string; path: string }>;
  const unsaved = new Set<string>();
  for (const row of rows) {
    // A folder that is gone holds nothing to lose.
    if (!verdicts.get(row.topicId)?.archivable || !existsSync(row.path)) continue;
    const status = await git(row.path, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"]).catch(() => null);
    if (status?.code !== 0 || realDirtPaths(status.stdout).length > 0) unsaved.add(row.sessionKey);
  }
  return unsaved;
}

export interface FinishedArchiveDeps {
  db: Database;
  /** The install's phrases: none (`off`) switches the whole sweep off, declared chats included. */
  phrases: () => string[];
  verdicts: () => ReadonlyMap<string, ArchiveVerdict>;
  archive: (topicId: string) => void;
  /**
   * True while the session still works: a turn running, any background work
   * (process, task, child agent) not concluded, or open todos. Such a chat is
   * skipped, never stopped, and tried again on the next pass.
   */
  isLive: (sessionKey: string) => boolean;
  now?: () => number;
  log?: (msg: string) => void;
}

/** One pass; returns the ids archived. A failure on one topic never stops the others. */
export function sweepFinishedSessions(deps: FinishedArchiveDeps): string[] {
  if (deps.phrases().length === 0) return [];
  const now = (deps.now ?? Date.now)();
  const candidates = lastAssistantMessages(deps.db);
  const picked = new Set(pickFinished(candidates, deps.verdicts(), now));
  const ids = candidates
    .filter((c) => picked.has(c.topicId) && !deps.isLive(c.sessionKey))
    .map((c) => c.topicId);
  const done: string[] = [];
  for (const id of ids) {
    try { deps.archive(id); done.push(id); } catch (err) { deps.log?.(`[finished-session] archive ${id} failed: ${(err as Error)?.message ?? err}`); }
  }
  return done;
}
