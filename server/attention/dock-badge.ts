/**
 * WHAT THE PUSH BADGE COUNTS: the one list of what waits for the person (`/api/needs-you`), so the phone says the number
 * of the bell and of the board. With `dockCount` at `needs-you` every row counts; at `lit` (the default) the rows the
 * bell counts (`countsOnBell`).
 */
import { countsOnBell, type DockCountMode, type NeedsYouRow } from "../../shared/needs-you";

export function badgeCount(mode: DockCountMode, rows: readonly NeedsYouRow[], now: number): number {
  return mode === "needs-you" ? rows.length : rows.filter((r) => countsOnBell(r, now)).length;
}
