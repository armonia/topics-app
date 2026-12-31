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
import { TaskServiceError } from "../../services/tasks/shared-constants";

const HOLD = `AND NOT EXISTS (
              SELECT 1 FROM mail_waits mw
               WHERE mw.owner_kind = 'card' AND mw.owner_id = tasks.id AND tasks.wait_reason = 'mail-wait:' || mw.id
                 AND (mw.status = 'open' OR mw.wake_state = 'pending'))`;

const known = new WeakSet<Database>();

function hasMailWaits(db: Database): boolean {
  if (known.has(db)) return true;
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_waits'").get()) return false;
  known.add(db);
  return true;
}

/** The SQL to append to the claim's WHERE: empty on a database with no `mail_waits` table. */
export function mailWaitHoldSql(db: Database): string {
  return hasMailWaits(db) ? HOLD : "";
}

/**
 * ONE MAIL WAIT PER CARD: the wake of a wait finds only a card parked on it, so parking a held
 * card on another wait, a second mail or a timed one (`waitId` empty), would lose the mail of the
 * first. Throws, naming the wait that holds it.
 */
export function refuseSecondMailWait(db: Database, taskId: string, waitId: string): void {
  if (!hasMailWaits(db)) return;
  const held = db.query(
    `SELECT mw.id, mw.from_match, mw.mailbox, mw.expires_at FROM tasks JOIN mail_waits mw ON tasks.wait_reason = 'mail-wait:' || mw.id
      WHERE tasks.id = ? AND mw.owner_kind = 'card' AND mw.owner_id = tasks.id AND mw.id != ? AND (mw.status = 'open' OR mw.wake_state = 'pending')`,
  ).get(taskId, waitId) as { id: string; from_match: string; mailbox: string; expires_at: string } | null;
  if (!held) return;
  throw new TaskServiceError(
    "already_waiting",
    `the card already waits for a mail from ${held.from_match} on ${held.mailbox} (wait ${held.id}, until ${held.expires_at}): one mail wait per card. Ask for the next one when this one wakes the card, or cancel it first.`,
  );
}
