/**
 * WHAT THE PUSH BADGE COUNTS: the one list of what waits for the person (`/api/needs-you`), so the phone says the number
 * of the bell and of the board. With `dockCount` at `needs-you` every row counts; at `lit` (the default) the rows the
 * bell counts (`countsOnBell`), a card once whatever number of questions it has.
 */
import { countsOnBell, type DockCountMode, type NeedsYouRow } from "../../shared/needs-you";

export function badgeCount(mode: DockCountMode, rows: readonly NeedsYouRow[], now: number): number {
  if (mode === "needs-you") return rows.length;
  return new Set(rows.filter((r) => countsOnBell(r, now)).map((r) => (r.source === "card" && r.taskId) || r.key)).size;
}
