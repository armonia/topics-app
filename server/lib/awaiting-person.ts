/**
 * SINCE WHEN A SESSION HAS BEEN WAITING FOR A PERSON, or null when it is not.
 *
 * One answer for `/api/topics/streaming` and for the machine's turn ceiling
 * (`boot/turn-ceiling-wiring.ts`): a chat the sidebar shows as waiting is not
 * working, so it takes no place on the machine.
 */
import type { Database } from "bun:sqlite";
import { decodeCol } from "../../shared/message-blob";
import { humanHoldAgeMs } from "./human-hold";
import { waitingAskStartedAt } from "./waiting-ask";

export function awaitingPersonSince(
  db: Pick<Database, "query">,
  sessionKey: string,
  /** The provider's own reading (the CLI's native questions). */
  providerSince: () => number | null,
  now = Date.now(),
): number | null {
  // A provider that cannot suspend has no such reading, and a dead one must not fail the others.
  try {
    const since = providerSince();
    if (since != null) return since;
  } catch { /* provider gone */ }
  // Topics' panel goes through the MCP bridge: a question or a permission held there.
  const holdAge = humanHoldAgeMs(sessionKey, now);
  if (holdAge != null) return now - holdAge;
  // The row last: the only source that survives a restart, with both maps above empty.
  try {
    const row = db.query(
      "SELECT tool_calls, blocks FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1",
    ).get(sessionKey) as { tool_calls?: unknown; blocks?: unknown } | null;
    return waitingAskStartedAt(decodeCol(row?.tool_calls), decodeCol(row?.blocks), now);
  } catch { return null; }
}
