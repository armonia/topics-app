/**
 * THE WAKES A CHAT IS OWED LEAVE AS ONE MESSAGE.
 *
 * A busy chat lets its ended waits queue: files and processes, pull requests,
 * mails. Sent one per wait, each opened a turn of its own, hours later, to say
 * something the chat often knew already. Whichever wait is delivered first now
 * takes every other one the chat is owed with it.
 *
 * The key of the message names every wait in it (`mail-wait:<id>,<id>`), so the
 * user row is still the proof that each of them arrived, across a restart too.
 */
import type { Database } from "bun:sqlite";

export const MAIL_WAKE_KEY_PREFIX = "mail-wait:";

const OWNED = [
  ["local_waits", "session_key = ?1"],
  ["pr_waits", "session_key = ?1"],
  ["mail_waits", "owner_kind = 'chat' AND owner_id = ?1"],
] as const;

export interface WakeBatch { ids: string[]; text: string }

/** Is the wake of this wait already a row of the chat, alone or with others? */
export function wakeStored(db: Database, sessionKey: string, waitId: string): boolean {
  return !!db.query(
    `SELECT 1 FROM messages WHERE session_key = ?1 AND client_message_id >= 'mail-wait:' AND client_message_id < 'mail-wait;'
       AND instr(',' || substr(client_message_id, 11) || ',', ',' || ?2 || ',') > 0 LIMIT 1`,
  ).get(sessionKey, waitId);
}

/** A database may hold only the tables of the waits it uses. */
function waitTables(db: Database) {
  const known = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  return OWNED.filter(([table]) => known.get(table));
}

export function markWakesDelivered(db: Database, ids: readonly string[]): void {
  for (const [table] of waitTables(db)) {
    for (const id of ids) db.query(`UPDATE ${table} SET wake_state = 'delivered' WHERE id = ? AND wake_state = 'pending'`).run(id);
  }
}

/**
 * What to send for `target`: it and every other wake the chat is owed. Null when
 * there is nothing left to send (it left with an earlier message, or was
 * withdrawn). A target that is no wait (a rule action) goes alone, as it is.
 */
export function wakeBatch(db: Database, sessionKey: string, target: { id: string; wakeText: string | null }): WakeBatch | null {
  const tables = waitTables(db);
  const own = tables
    .map(([table, mine]) => db.query(`SELECT wake_state FROM ${table} WHERE ${mine} AND id = ?2`).get(sessionKey, target.id) as { wake_state: string } | null)
    .find(Boolean);
  if (!own) return { ids: [target.id], text: target.wakeText ?? "" };
  if (own.wake_state !== "pending") return null;
  const owed = tables.flatMap(([table, mine]) =>
    db.query(`SELECT id, wake_text, created_at FROM ${table} WHERE ${mine} AND wake_state = 'pending'`).all(sessionKey) as Array<{ id: string; wake_text: string | null; created_at: string }>);
  const stored = owed.filter((w) => wakeStored(db, sessionKey, w.id));
  markWakesDelivered(db, stored.map((w) => w.id));
  if (stored.some((w) => w.id === target.id)) return null;
  const going = owed.filter((w) => !stored.includes(w)).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const texts = going.map((w) => w.wake_text ?? "");
  const text = going.length === 1 ? texts[0]!
    : `${going.length} waits of this chat ended while their messages were queued. All of them are here, none will follow on its own.\n\n${texts.join("\n\n")}`;
  return { ids: going.map((w) => w.id), text };
}
