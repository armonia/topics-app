/**
 * The person's own words, carried into a delegated mandate (SUBAGENT-43).
 *
 * A mandate is the parent's paraphrase, and a paraphrase drops things: on 21/12
 * "should the wall bridge not be timed?" reached the child as "keep the reps".
 * Nobody downstream could see what was missing, so the original travels along.
 */
import type { Database } from "bun:sqlite";
import { decodeCol } from "../../shared/message-blob";
import { openerOf } from "../close-state/reader";
import { cardOriginWords } from "../services/request-audit";
import { personText } from "./person-text";

const WINDOW_MS = 48 * 3600 * 1000;
const MAX_MESSAGES = 8;
const MAX_EACH = 2000;
const MAX_TOTAL = 6000;

const HEADING = "## The person's own words in this chat (verbatim, oldest first)";

/**
 * In a card's chat (`taskId`) the request usually lives elsewhere: the message
 * the card was born from leads the list, whatever its age.
 */
export function withPersonAsks(db: Database, parentKey: string, prompt: string, now = Date.now(), taskId: string | null = null): string {
  if (!parentKey.startsWith("topic:") || prompt.includes(HEADING)) return prompt;
  const rows = db.query(
    `SELECT content, timestamp, client_message_id AS key, CASE WHEN typeof(blocks) = 'text' THEN blocks END AS marks FROM messages
      WHERE session_key = ? AND role = 'user' AND client_message_id IS NOT NULL AND timestamp BETWEEN ? AND ?
      ORDER BY sort_order DESC`,
  ).all(parentKey, new Date(now - WINDOW_MS).toISOString(), new Date(now).toISOString()) as Array<{ content: unknown; timestamp: string; key: string; marks: string | null }>;

  const origin = taskId ? cardOriginWords(db, taskId) : "";
  const quoted: string[] = [];
  let total = 0;
  for (const row of rows) {
    // A long message is stored compressed.
    const content = decodeCol(row.content) ?? "";
    // The marks of the row say what a key cannot: another agent's message is not the person's.
    if (openerOf(content, row.marks) !== "person") continue;
    const text = personText(content, row.key);
    if (!text || origin.includes(text)) continue;
    const cut = text.length > MAX_EACH ? `${text.slice(0, MAX_EACH)} [cut]` : text;
    if (quoted.length === MAX_MESSAGES || total + cut.length > MAX_TOTAL) break;
    total += cut.length;
    quoted.unshift(`[${row.timestamp}]\n${cut}`);
  }
  if (origin) quoted.unshift(`[the message this card was born from]\n${origin}`);
  if (quoted.length === 0) return prompt;
  const block = `\n\n---\n${HEADING}\n` +
    "The mandate above is a paraphrase: where it differs from these words, these win. " +
    "Do not widen your task, but end your answer by naming every request below that touches it " +
    "and is left undone.\n\n" +
    quoted.join("\n\n");
  // A cut inside a surrogate pair leaves half a character: U+FFFD, as the Rust server writes it.
  return prompt + block.replace(/\p{Surrogate}/gu, "\uFFFD");
}

/** `withPersonAsks` for a spawn, fail-open: an unreadable row never blocks it. */
export function mandateWithPersonAsks(db: Database, parentKey: string, prompt: string, taskOf: () => string | null): string {
  try {
    return withPersonAsks(db, parentKey, prompt, Date.now(), taskOf());
  } catch (err) {
    console.warn(`[spawn] the person's words were not read: ${err instanceof Error ? err.message : String(err)}`);
    return prompt;
  }
}
