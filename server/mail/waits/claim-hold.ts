/**
 * THE CLAIM HOLD OF A CARD PARKED ON A MAIL WAIT (rule P4).
 *
 * A card parked on a wait (`wait_reason = 'mail-wait:<id>'`) stays out of the
 * claim while that wait is open or its wake is still owed. The deadline alone
 * (`dispatch_deferred_until`) is not enough: a claim one second after it would
 * open the turn before the wake wrote its note, and the wake would then find
 * the card taken and leave no trace of what happened. Delivering the wake or
 * withdrawing the wait clears `wait_reason`, and a person moving the card
 * changes it: either way the hold lets go.
 *
 * The clause reads `mail_waits` only where that table exists, so a database
 * without the mail migrations (a test bench of the tasks alone) claims as before.
 */
import type { Database } from "bun:sqlite";

const HOLD = `AND NOT EXISTS (
              SELECT 1 FROM mail_waits mw
               WHERE mw.owner_kind = 'card' AND mw.owner_id = tasks.id AND tasks.wait_reason = 'mail-wait:' || mw.id
                 AND (mw.status = 'open' OR mw.wake_state = 'pending'))`;

const known = new WeakSet<Database>();

/** The SQL to append to the claim's WHERE: empty on a database with no `mail_waits` table. */
export function mailWaitHoldSql(db: Database): string {
  if (known.has(db)) return HOLD;
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_waits'").get()) return "";
  known.add(db);
  return HOLD;
}
