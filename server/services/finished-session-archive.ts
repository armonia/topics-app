/**
 * A CHAT THAT SAID IT IS DONE GETS ARCHIVED (card 5bf179ea).
 *
 * Whoever opens a session closes it, but a chat that ended with "you can close
 * this" and then sat open for days is a leak nobody sees. The words are the
 * install's own (`finishedSessionPhrases`: unset = the defaults below, `off` = never): what a chat says to
 * announce the end is a convention of whoever writes the prompts, not of the
 * product. Only a plain closing statement counts (`FINISHED_PHRASE_RULES`), and
 * only when the chat is quiet: nothing after it (any row, a user message, a
 * command or child-agent notice, even undated, restarts the wait), no turn
 * running, no background work or open todo (`isLive`). A chat still working is skipped and tried
 * again on the next pass.
 *
 * The decision is pure; the sweep reads the topics whose LAST message is an
 * assistant reply (a user message after it means the chat went on) and archives
 * through the injected `archive`, the same full archive the sidebar uses.
 */
import type { Database } from "bun:sqlite";
import { deriveToolDetail } from "../../shared/tool-detail";

/** How long a finished chat must sit untouched before it is archived. */
export const FINISHED_IDLE_MS = 30 * 60_000;

/** Used while the install has not written its own list. */
export const DEFAULT_FINISHED_PHRASES: readonly string[] = ["you can close this", "puoi chiuderla"]; // allow-italian: a phrase chats really end with

/**
 * The rules that read a phrase, kept beside the phrases (card 5bf179ea, verifiers).
 * Code (fenced blocks and inline spans) is dropped first, spaces collapse, and a
 * phrase may wrap across a line. It counts only when it ENDS its sentence: right
 * after it (past bold or italic marks) comes a period, an exclamation mark or the
 * end of the line. Almost anything may stand before it ("All delivered: you can
 * close this."), but not one of `conditions` in the same sentence ("If the goal
 * is v2, you can close this."). A question, a quoted phrase, and a message that
 * also holds one of `vetoes` or `pendingChoice`, or a question mark anywhere outside code, never count.
 */
export const FINISHED_PHRASE_RULES = {
  vetoes: ["non chiuderla", "non puoi chiuderla", "do not close", "don't close", "dont close", "can't close", "cannot close"], // allow-italian: the opposite phrases chats write
  /** A chat still waiting for a choice of the user's is not done, whatever it says. */
  pendingChoice: ["da decidere", "ok / ok ma", "ok/ok ma", "to decide"], // allow-italian: the choice block chats write
  conditions: ["se", "quando", "appena", "if", "when", "once", "unless"], // allow-italian: words that make the phrase a promise
  quotes: ["\"", "'", "«", "»", "“", "”", "‘", "’"],
  /** What may close the sentence right after the phrase; "\n" is the end of the line. */
  enders: [".", "!", "\n"],
  /** Inline markup that may wrap a phrase without changing it. */
  markup: ["*", "_"],
} as const;

/** Splits the setting (one phrase per line or comma separated) into lowercase phrases. */
export function parsePhrases(raw: string | null | undefined): string[] {
  return (raw ?? "").split(/[\n,]/).map((p) => p.trim().toLowerCase()).filter(Boolean);
}

/** Lowercase, no code, one space between words, one "\n" between lines. */
export function normalizeMessage(text: string): string {
  return text.toLowerCase()
    .replace(/```[\s\S]*?(```|$)/g, "\n")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\bhttps?:\/\/\S+/g, " ") // a URL, bare or inside a markdown link: its "?" is a query, not a question
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n\s*/g, "\n")
    .trim();
}

/** True when `text` (the last assistant message) says the chat is done, by the rules above. */
export function saysFinished(text: string, phrases: readonly string[]): boolean {
  const { vetoes, pendingChoice, conditions, quotes, enders, markup } = FINISHED_PHRASE_RULES;
  const low = normalizeMessage(text);
  if (vetoes.some((v) => low.includes(v))) return false;
  if (pendingChoice.some((v) => low.includes(v))) return false;
  if (low.includes("?")) return false; // a question anywhere: the chat still asks something
  const flat = low.replace(/\n/g, " "); // same length: a phrase may wrap across a line
  for (const phrase of phrases) {
    for (let at = flat.indexOf(phrase); at >= 0; at = flat.indexOf(phrase, at + 1)) {
      let before = at;
      while (before > 0 && (markup as readonly string[]).includes(low[before - 1]!)) before--;
      if ((quotes as readonly string[]).includes(low[before - 1]!)) continue; // quoted: cited, not said
      const opening = Math.max(...[".", "!", "?", "\n"].map((e) => low.lastIndexOf(e, at - 1))) + 1;
      const words = low.slice(opening, at).split(/[^\p{L}']+/u);
      if (conditions.some((c) => words.includes(c))) continue; // a promise, not an end
      let after = at + phrase.length;
      while (after < low.length && (markup as readonly string[]).includes(low[after]!)) after++;
      if (after !== low.length && !(enders as readonly string[]).includes(low[after]!)) continue;
      return true;
    }
  }
  return false;
}

export interface FinishedCandidate {
  topicId: string;
  sessionKey: string;
  /** Text of the last message of the chat, which must be an assistant one. */
  lastText: string;
  /** ISO time of that message. */
  lastAt: string;
}

/** The topics to archive now: the last word is an assistant one, it says "done", and it is old enough. */
export function pickFinished(
  candidates: readonly FinishedCandidate[],
  phrases: readonly string[],
  now: number,
  idleMs: number = FINISHED_IDLE_MS,
): string[] {
  if (phrases.length === 0) return [];
  const out: string[] = [];
  for (const c of candidates) {
    const at = Date.parse(c.lastAt);
    if (!Number.isFinite(at) || now - at < idleMs) continue;
    if (saysFinished(c.lastText, phrases)) out.push(c.topicId);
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

export interface FinishedArchiveDeps {
  db: Database;
  phrases: () => string[];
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
  const phrases = deps.phrases();
  if (phrases.length === 0) return [];
  const now = (deps.now ?? Date.now)();
  const candidates = lastAssistantMessages(deps.db);
  const picked = new Set(pickFinished(candidates, phrases, now));
  const ids = candidates
    .filter((c) => picked.has(c.topicId) && !deps.isLive(c.sessionKey))
    .map((c) => c.topicId);
  const done: string[] = [];
  for (const id of ids) {
    try { deps.archive(id); done.push(id); } catch (err) { deps.log?.(`[finished-session] archive ${id} failed: ${(err as Error)?.message ?? err}`); }
  }
  return done;
}
