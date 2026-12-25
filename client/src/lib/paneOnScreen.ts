/**
 * Is this pane drawn in a layout right now, focused or not? A hidden tab, a
 * collapsed cell and a parked project are all `display: none` somewhere above
 * the pane's shell, so it has no box.
 */
export function isPaneOnScreen(paneId: string): boolean {
  if (typeof document === 'undefined') return false;
  return Array.from(document.querySelectorAll('[data-find-pane]'))
    .some((shell) => shell.getAttribute('data-find-pane') === paneId && shell.getClientRects().length > 0);
}
