/**
 * THE NUMBER THE DOCK, THE TRAY AND THE PWA BADGE SAY. With the `dockCount`
 * setting at `lit` (default) it is the ledger total as ever; at `needs-you` it
 * is the rows of `/api/needs-you`, and until that list has been read the
 * ledger total stands, so the badge never flashes to zero on a reload.
 */
import type { DockCountMode } from '../../../shared/needs-you';

export function dockNumber(mode: DockCountMode, ledgerTotal: number, needsYouRows: number | null): number {
  if (mode === 'needs-you' && needsYouRows !== null) return needsYouRows;
  return ledgerTotal;
}

/** The setting as stored: anything but `needs-you` is `lit`. */
export function dockCountMode(raw: string | null | undefined): DockCountMode {
  return raw === 'needs-you' ? 'needs-you' : 'lit';
}
