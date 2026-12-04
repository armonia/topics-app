/**
 * WHAT THE BADGES COUNT. The Dock, the tray, the PWA badge and the push badge
 * say one number. With `dockCount` at `lit` (the default) it is the lit
 * subjects, as ever; at `needs-you` it is the rows of `/api/needs-you`.
 */
import type { DockCountMode } from "../../shared/needs-you";

export function badgeCount(mode: DockCountMode, counts: { lit: number; needsYou: number }): number {
  return mode === "needs-you" ? counts.needsYou : counts.lit;
}
