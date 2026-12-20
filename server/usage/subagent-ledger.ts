/**
 * A native child's turn is in two places: the assistant rows in `messages` and,
 * once the turn is reported, one `usage_records` row with `purpose = 'subagent'`
 * under the child's cwd (card df4e63d5). A total must count each turn once.
 *
 * The ledger row wins where it exists, because it carries the folder the child
 * worked in (the chat's own project is often another one). A message counts
 * unless a ledger row of the same session was written at or after it: the turn
 * still running, and every turn from before the ledger, stay on `messages`.
 */
import type { Database } from "bun:sqlite";

/** The last ledger row time (ms) per child session. */
export function ledgerCoverage(db: Database): Map<string, number> {
  const rows = db.query("SELECT session_key sk, MAX(timestamp) mx FROM usage_records WHERE purpose = 'subagent' GROUP BY session_key").all() as Array<{ sk: string; mx: number }>;
  return new Map(rows.map((r) => [r.sk, r.mx]));
}

/** Whether the message at `tsMs` of this session is already in a ledger row. */
export const coveredByLedger = (coverage: Map<string, number>, sessionKey: string, tsMs: number): boolean =>
  (coverage.get(sessionKey) ?? -1) >= tsMs;

/** The same rule for a query over `messages m`: join this on `lg.sk = m.session_key`, filter with `LEDGER_UNCOVERED`. */
export const LEDGER_JOIN = "LEFT JOIN (SELECT session_key sk, MAX(timestamp) mx FROM usage_records WHERE purpose = 'subagent' GROUP BY session_key) lg ON lg.sk = m.session_key";
export const LEDGER_UNCOVERED = "(lg.mx IS NULL OR lg.mx < CAST(strftime('%s', m.timestamp) AS INTEGER) * 1000)";
