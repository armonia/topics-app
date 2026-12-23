/**
 * The last elements that held the focus, newest first.
 *
 * A dialog gives the focus back to what opened it. When that is gone by then (a
 * notice that leaves with its answer, a row that was deleted) the focus fell on
 * `<body>` and the next Tab started from the top of the window. The place the
 * person was in just before is the next best answer.
 */
const KEPT = 4;
let trail: WeakRef<HTMLElement>[] = [];

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || el === document.body) return;
    trail = [new WeakRef(el), ...trail.filter((r) => r.deref() !== el)].slice(0, KEPT);
  });
}

/** The newest one still on screen, outside `gone`. Not a field under a finger: focusing it opens the keyboard. */
export function lastFocusedOutside(gone: HTMLElement | null): HTMLElement | null {
  const touch = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  for (const ref of trail) {
    const el = ref.deref();
    if (!el?.isConnected || gone?.contains(el) || el.getClientRects().length === 0) continue;
    if (touch && el.matches('input, textarea, [contenteditable="true"]')) continue;
    return el;
  }
  return null;
}
