/**
 * The person's own words, carried into a delegated mandate (SUBAGENT-41).
 *
 * A mandate is the parent's paraphrase, and a paraphrase drops things: on 21/12
 * "should the wall bridge not be timed?" reached the child as "keep the reps".
 * Nobody downstream could see what was missing, so the original travels along.
 */
import type { Database } from "bun:sqlite";

const WINDOW_MS = 48 * 3600 * 1000;
const MAX_MESSAGES = 8;
const MAX_EACH = 2000;
const MAX_TOTAL = 6000;

// The keys a person's send carries: a UUID from the app (`steer-` mid-turn) or
// the channel bridge. Mandates (`drive:`), wakes and mail waits are machine text,
// stored with role `user` too.
const PERSON_KEY = /^(steer-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHANNEL_KEY = "channels-turn-";
// The bridge wraps each sender in a tag; `da="-"` is a scheduled job, not a person.
const CHANNEL_MESSAGE = /<messaggio da="(?!-")[\s\S]*?<\/messaggio>/g;

function personText(content: string, key: string): string {
  if (PERSON_KEY.test(key)) return content.trim();
  if (!key.startsWith(CHANNEL_KEY)) return "";
  return content.match(CHANNEL_MESSAGE)?.join("\n") ?? "";
}

const HEADING = "## The person's own words in this chat (verbatim, oldest first)";

export function withPersonAsks(db: Database, parentKey: string, prompt: string, now = Date.now()): string {
  if (!parentKey.startsWith("topic:") || prompt.includes(HEADING)) return prompt;
  const rows = db.query(
    `SELECT content, timestamp, client_message_id AS key FROM messages
      WHERE session_key = ? AND role = 'user' AND client_message_id IS NOT NULL AND timestamp BETWEEN ? AND ?
      ORDER BY sort_order DESC`,
  ).all(parentKey, new Date(now - WINDOW_MS).toISOString(), new Date(now).toISOString()) as Array<{ content: string; timestamp: string; key: string }>;

  const quoted: string[] = [];
  let total = 0;
  for (const row of rows) {
    const text = personText(row.content, row.key);
    if (!text) continue;
    const cut = text.length > MAX_EACH ? `${text.slice(0, MAX_EACH)} [cut]` : text;
    if (quoted.length === MAX_MESSAGES || total + cut.length > MAX_TOTAL) break;
    total += cut.length;
    quoted.unshift(`[${row.timestamp}]\n${cut}`);
  }
  if (quoted.length === 0) return prompt;
  return `${prompt}\n\n---\n${HEADING}\n` +
    "The mandate above is a paraphrase: where it differs from these words, these win. " +
    "Do not widen your task, but end your answer by naming every request below that touches it " +
    "and is left undone.\n\n" +
    quoted.join("\n\n");
}
