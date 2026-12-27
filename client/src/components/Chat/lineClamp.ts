/**
 * WHICH TEXTS ARE LONGER THAN THEIR SHORT VIEW, told by one observer for the
 * whole app.
 *
 * The lines are cut by CSS (`.session-text` in `index.css`); CSS cannot say «cut
 * at three only what is longer than four», so the height of each text is read
 * here, from the size the observer is handed: no layout read per row, and a
 * hundred rows are one callback. It runs before the paint, and it is created
 * when this module loads, so before the list's own observer: the list measures
 * a row that already has its final height.
 */
const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver((entries) => {
  const decided: Array<[HTMLElement, boolean]> = [];
  for (const entry of entries) {
    const box = entry.target.parentElement;
    const height = entry.contentRect.height;
    // A hidden pane measures zero, and an open text has another layout: neither says anything new.
    if (!box || height === 0 || box.hasAttribute('data-open')) continue;
    const style = getComputedStyle(box);
    const whole = Number(style.getPropertyValue('--session-whole')) * parseFloat(style.lineHeight);
    decided.push([box, height > whole + 1]);
  }
  for (const [box, long] of decided) box.toggleAttribute('data-long', long);
});

/** Ref of the text inside a `.session-text` box. */
export function observeLines(el: HTMLElement | null): (() => void) | void {
  if (!el || !observer) return;
  observer.observe(el);
  return () => observer.unobserve(el);
}
