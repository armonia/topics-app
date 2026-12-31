/** Whether a row answers the person, as the resume sweep reads it (`ripresa-boot.ts`). */
import type { Database } from "bun:sqlite";
import { MACHINE_ROW_SQL } from "../../shared/prompt-number";
import { decodeCol } from "../../shared/message-blob";
import type { ContentBlock } from "../types";

/** A resend spends an attempt or a probe: no honest chain of cut answers is longer. */
const MAX_HOPS = 32;

/**
 * The row answers the person's message: its parent_id is a user row, not one
 * the machine wrote (`MACHINE_ROW_KINDS`: a command's wake, a goal's
 * continuation, the board's envelope, whose answer is a wake's: resent, the
 * wake went back in the person's place), and that message is not a /compact
 * the CLI already carried out. A /compact's own row is dropped once the
 * compaction ends (it has nothing to show, routes/chat.ts `discardIfEmptyTurn`),
 * so the next turn the CLI opens by itself, a wake, hangs from the "/compact"
 * message as if it answered it: resent, it would compact a second time. The
 * compaction's receipt is its `manual` marker, anchored on the message of the
 * turn that made it.
 */
export function answersPersonsMessage(db: Pick<Database, "query">, sessionKey: string, rowId: string): boolean {
  const parentOf = db.query(
    `SELECT p.id AS id, p.role AS role, ${MACHINE_ROW_SQL.replaceAll("blocks", "p.blocks")} AS machine, p.blocks AS blocks FROM messages m JOIN messages p ON p.id = m.parent_id WHERE m.id = ? AND m.session_key = ?`,
  );
  let below = rowId;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const parent = parentOf.get(below, sessionKey) as { id: string; role: string; machine: number; blocks: unknown } | undefined | null;
    if (!parent) return false;
    if (parent.role === "user") return !parent.machine && !compactionCarriedOut(db, sessionKey, parent.id);
    // A cut answer the sweep already sent the same message again for, or a notice under one.
    let blocks: ContentBlock[] | null = null;
    try { blocks = JSON.parse(decodeCol(parent.blocks) ?? "null") as ContentBlock[] | null; } catch { return false; }
    if (!blocks?.some((b) => b.kind === "ripreso") && !(blocks?.length && blocks.every((b) => b.kind === "background-notice"))) return false;
    below = parent.id;
  }
  return false;
}

/** The person's message is a /compact the CLI carried out: its `manual`
 *  compaction marker is anchored on it, and it outlives a reload. */
export function compactionCarriedOut(db: Pick<Database, "query">, sessionKey: string, messageId: string): boolean {
  return !!db.query(
    `SELECT 1 FROM compaction_markers WHERE session_key = ? AND after_message_id = ? AND trigger = 'manual' LIMIT 1`,
  ).get(sessionKey, messageId);
}

/** The row carries the machine's mark: its words are not a person's. */
export function machineRow(db: Pick<Database, "query">, messageId: string): boolean {
  return !!(db.query(`SELECT ${MACHINE_ROW_SQL} AS machine FROM messages WHERE id = ?`).get(messageId) as { machine: number } | null)?.machine;
}
