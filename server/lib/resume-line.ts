/**
 * THE RESUME'S PLACE UNDER THE MACHINE CEILING (`services/turn-ceiling.ts`):
 * after a restart the chats come back in groups, not all in the same second.
 */
import type { Database } from "bun:sqlite";
import { sharedTurnCeiling } from "../services/turn-ceiling";
import { NOT_STEERED_ROW } from "./steered-row";

/** The chats whose resume is waiting: a later sweep does not judge them twice. */
export const resumesInLine = new Set<string>();

/**
 * Waits BEFORE the resend is traced, or a restart while in line would count an
 * attempt that never left. False when the chat moved on meanwhile (somebody
 * wrote in it): there is nothing left to resume. `onWait` runs when it has to
 * wait: the boot hold goes then, or it would refuse a person's message.
 */
export async function placeForResume(db: Pick<Database, "query">, sessionKey: string, rowId: string, onWait: () => void): Promise<boolean> {
  const ceiling = sharedTurnCeiling();
  if (!ceiling || ceiling.tryAdmit(sessionKey)) return true;
  resumesInLine.add(sessionKey);
  onWait();
  try {
    await ceiling.admit(sessionKey);
  } finally {
    resumesInLine.delete(sessionKey);
  }
  const last = db.query(
    `SELECT id FROM messages WHERE session_key = ? AND ${NOT_STEERED_ROW} ORDER BY rowid DESC LIMIT 1`,
  ).get(sessionKey) as { id: string } | null;
  if (last?.id === rowId) return true;
  console.log(`[ripresa] ${sessionKey}: the chat moved on while the resume was in line, nothing to resend`);
  return false;
}
