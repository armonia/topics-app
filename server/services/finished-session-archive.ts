/**
 * A CHAT THAT SAID IT IS DONE GETS ARCHIVED (card 5bf179ea).
 *
 * Whoever opens a session closes it, but a chat that ended with "you can close
 * this" and then sat open for days is a leak nobody sees. The words are the
 * install's own (`finishedSessionPhrases`: unset = the defaults below, `off` = never): what a chat says to
 * announce the end is a convention of whoever writes the prompts, not of the
 * product. Only a plain closing statement counts (`FINISHED_PHRASE_RULES`), and
 * only when the chat is quiet: nothing after it, no turn running, no background
 * work started after it (`isLive`). A chat still working is skipped and tried
 * again on the next pass.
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

/**
 * The rules that read a phrase, kept beside the phrases (card 5bf179ea, verifier).
 * A phrase counts only when it opens a sentence or a line, that sentence ends
 * with a period or the end of the line, it is not a question, not quoted, holds
 * none of `conditions` ("you can close it when CI is green" is a promise, not
 * an end), and the message holds none of `vetoes` anywhere.
 */
export const FINISHED_PHRASE_RULES = {
  conditions: ["quando", "dopo", "se", "appena", "finché", "when", "after", "if", "once", "until", "unless", "as soon as"], // allow-italian: words chats really write
  vetoes: ["non chiuderla", "do not close", "don't close", "dont close"], // allow-italian: the opposite phrase chats write
  quotes: ["\"", "'", "«", "»", "“", "”", "‘", "’", "`"],
  /** Markup that may stand around a phrase without changing it: bold, bullets, quotes-blocks. */
  markup: ["*", "_", "-", ">", "•", "#"],
} as const;

/** Splits the setting (one phrase per line or comma separated) into lowercase phrases. */
export function parsePhrases(raw: string | null | undefined): string[] {
  return (raw ?? "").split(/[\n,]/).map((p) => p.trim().toLowerCase()).filter(Boolean);
}

const SENTENCE_ENDS = [".", "!", "?", "\n"];

function skipBack(text: string, at: number, chars: readonly string[]): number {
  while (at > 0 && (text[at - 1] === " " || text[at - 1] === "\t" || chars.includes(text[at - 1]!))) at--;
  return at;
}

function hasWord(sentence: string, word: string): boolean {
  const padded = ` ${sentence.replace(/[^\p{L}\p{N}']+/gu, " ")} `;
  return padded.includes(` ${word} `);
}

/** True when one occurrence of a phrase is a plain, unconditional statement that the chat is done. */
function plainStatementAt(low: string, at: number, phrase: string): boolean {
  const { conditions, quotes, markup } = FINISHED_PHRASE_RULES;
  // Opens a sentence or a line: only markup, quotes and spaces between it and the previous end.
  const head = skipBack(low, at, [...markup, ...quotes]);
  if (head > 0 && !SENTENCE_ENDS.includes(low[head - 1]!)) return false;
  // Not quoted: a quote right before it means it is cited, not said.
  if (quotes.includes(low[skipBack(low, at, markup) - 1] as never)) return false;
  // The rest of its sentence, up to the first end mark.
  let end = at + phrase.length;
  while (end < low.length && !SENTENCE_ENDS.includes(low[end]!)) end++;
  const tail = low.slice(at + phrase.length, end);
  if (low[end] === "?") return false; // a question
  if (conditions.some((c) => hasWord(`${phrase} ${tail}`, c))) return false;
  return true;
}

/** True when `text` (the last assistant message) says the chat is done, by the rules above. */
export function saysFinished(text: string, phrases: readonly string[]): boolean {
  const low = text.toLowerCase();
  if (FINISHED_PHRASE_RULES.vetoes.some((v) => low.includes(v))) return false;
  for (const phrase of phrases) {
    for (let at = low.indexOf(phrase); at >= 0; at = low.indexOf(phrase, at + phrase.length)) {
      if (plainStatementAt(low, at, phrase)) return true;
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

/** Open topics whose last message (by sort order, then time) is an assistant one. */
export function lastAssistantMessages(db: Database): FinishedCandidate[] {
  const rows = db.query(
    `SELECT t.id AS topicId, t.session_key AS sessionKey, m.content AS lastText, m.timestamp AS lastAt
       FROM topics t JOIN messages m ON m.session_key = t.session_key
      WHERE t.archived = 0 AND m.role = 'assistant'
        AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.session_key = m.session_key
              AND (n.sort_order > m.sort_order OR (n.sort_order = m.sort_order AND n.timestamp > m.timestamp)))`,
  ).all() as Array<{ topicId: string; sessionKey: string; lastText: string | null; lastAt: string | null }>;
  return rows.map((r) => ({ topicId: r.topicId, sessionKey: r.sessionKey, lastText: r.lastText ?? "", lastAt: r.lastAt ?? "" }));
}

export interface FinishedArchiveDeps {
  db: Database;
  phrases: () => string[];
  archive: (topicId: string) => void;
  /**
   * True while the session still works: a turn running, or background work
   * (process, task, child agent) started at or after `sinceMs`, the time of the
   * closing message. Such a chat is skipped, never stopped.
   */
  isLive: (sessionKey: string, sinceMs: number) => boolean;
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
    .filter((c) => picked.has(c.topicId) && !deps.isLive(c.sessionKey, Date.parse(c.lastAt)))
    .map((c) => c.topicId);
  const done: string[] = [];
  for (const id of ids) {
    try { deps.archive(id); done.push(id); } catch (err) { deps.log?.(`[finished-session] archive ${id} failed: ${(err as Error)?.message ?? err}`); }
  }
  return done;
}
