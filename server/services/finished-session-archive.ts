/**
 * A CHAT THAT SAID IT IS DONE GETS ARCHIVED (card 5bf179ea).
 *
 * Whoever opens a session closes it, but a chat that ended with "you can close
 * this" and then sat open for days is a leak nobody sees. The words are the
 * install's own (`finishedSessionPhrases`: unset = the defaults below, `off` = never): what a chat says to
 * announce the end is a convention of whoever writes the prompts, not of the
 * product. A negated form ("do not close") never counts, so the
 * phrase is matched only when it is not preceded by a negation word.
 *
 * The decision is pure; the sweep reads the topics whose LAST message is an
 * assistant reply (a user message after it means the chat went on) and archives
 * through the injected `archive`, the same full archive the sidebar uses.
 */
import type { Database } from "bun:sqlite";

/** How long a finished chat must sit untouched before it is archived. */
export const FINISHED_IDLE_MS = 30 * 60_000;

/** Used while the install has not written its own list. */
export const DEFAULT_FINISHED_PHRASES: readonly string[] = ["you can close this", "puoi chiuderla"]; // allow-italian: a phrase chats really end with

/** Words that turn a phrase into its opposite when they stand right before it. */
const NEGATIONS = ["non", "not", "don't", "do not", "dont", "never", "mai"];

/** Splits the setting (one phrase per line or comma separated) into lowercase phrases. */
export function parsePhrases(raw: string | null | undefined): string[] {
  return (raw ?? "").split(/[\n,]/).map((p) => p.trim().toLowerCase()).filter(Boolean);
}

/** True when `text` contains one of the phrases and that occurrence is not negated. */
export function saysFinished(text: string, phrases: readonly string[]): boolean {
  const low = text.toLowerCase();
  for (const phrase of phrases) {
    let from = 0;
    for (;;) {
      const at = low.indexOf(phrase, from);
      if (at < 0) break;
      const before = low.slice(Math.max(0, at - 12), at).trimEnd();
      if (!NEGATIONS.some((n) => before === n || before.endsWith(` ${n}`) || before.endsWith(`\n${n}`))) return true;
      from = at + phrase.length;
    }
  }
  return false;
}

export interface FinishedCandidate {
  topicId: string;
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

/** Open topics whose last message (by sort order, then time) is an assistant one. */
export function lastAssistantMessages(db: Database): FinishedCandidate[] {
  const rows = db.query(
    `SELECT t.id AS topicId, m.content AS lastText, m.timestamp AS lastAt
       FROM topics t JOIN messages m ON m.session_key = t.session_key
      WHERE t.archived = 0 AND m.role = 'assistant'
        AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.session_key = m.session_key
              AND (n.sort_order > m.sort_order OR (n.sort_order = m.sort_order AND n.timestamp > m.timestamp)))`,
  ).all() as Array<{ topicId: string; lastText: string | null; lastAt: string | null }>;
  return rows.map((r) => ({ topicId: r.topicId, lastText: r.lastText ?? "", lastAt: r.lastAt ?? "" }));
}

export interface FinishedArchiveDeps {
  db: Database;
  phrases: () => string[];
  archive: (topicId: string) => void;
  now?: () => number;
  log?: (msg: string) => void;
}

/** One pass; returns the ids archived. A failure on one topic never stops the others. */
export function sweepFinishedSessions(deps: FinishedArchiveDeps): string[] {
  const phrases = deps.phrases();
  if (phrases.length === 0) return [];
  const ids = pickFinished(lastAssistantMessages(deps.db), phrases, (deps.now ?? Date.now)());
  const done: string[] = [];
  for (const id of ids) {
    try { deps.archive(id); done.push(id); } catch (err) { deps.log?.(`[finished-session] archive ${id} failed: ${(err as Error)?.message ?? err}`); }
  }
  return done;
}
