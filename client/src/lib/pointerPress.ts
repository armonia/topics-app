/**
 * Whether a finger or a mouse button is down right now, and the moment after it comes up.
 *
 * A click needs the press and the release on the same element. Whatever changes size
 * between the two takes the pressed thing from under the pointer, and its click never
 * comes. Who is about to move the page asks here first, and waits for the release.
 */
let held = false;
let watching = false;
const waiting = new Set<() => void>();

function watch(): void {
  if (watching || typeof window === 'undefined') return;
  watching = true;
  const up = () => {
    held = false;
    const due = [...waiting];
    waiting.clear();
    for (const go of due) go();
  };
  window.addEventListener('pointerdown', () => { held = true; }, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
  // A release over another window is never told to this one.
  window.addEventListener('blur', up);
}

export function pressed(): boolean {
  watch();
  return held;
}

/** Runs `then` once nothing is down, `wait` ms later: never before the click of the press under way. Gives back the way to call it off. */
export function afterPress(then: () => void, wait = 0): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const go = () => { timer = setTimeout(then, wait); };
  if (pressed()) waiting.add(go);
  else go();
  return () => { waiting.delete(go); clearTimeout(timer); };
}
