/**
 * THE DEMO RESTS WHEN NOBODY USES IT. Its sessions are always "working", so their
 * loaders and the live cues drew for as long as the page stayed open: on a laptop
 * without a fast GPU, close to a whole core for a visitor reading the text below.
 *
 * So a while after the last thing the visitor did, the app is told what it already
 * hears when its window goes behind another one: nobody is looking. Every loop then
 * parks itself on `isWindowAwake()` and the picture stays as it is. A pointer, a key
 * or a chapter of the landing wakes it. The tour does not: it runs by itself, and
 * its synthetic events are not trusted.
 */

/** The marks have shown they move; after this long they only cost. */
export const REST_AFTER_MS = 10_000;
/** What `onWindowAwakeChange` (state/windowAwake.ts) listens to besides focus and blur. */
const AWAKE_EVENT = 'topics:window-unseen';
/** A window of the app with its content: until one is there the demo is still loading, not idle. */
const DRAWN = '[data-testid="project-window"], [data-task-card]';
/** A scenario that never draws one rests all the same. */
const LOADING_MAX_MS = 60_000;
const USED = ['pointermove', 'pointerdown', 'wheel', 'keydown', 'touchstart'];

export function installRest(restAfterMs = REST_AFTER_MS): void {
  const focused = document.hasFocus.bind(document);
  let resting = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastUse = Date.now();
  let drawn = false;
  const born = Date.now();
  document.hasFocus = () => !resting && focused();

  const check = (): void => {
    // On a slow machine the app can take longer than the wait itself: the count starts
    // from the picture, or the visitor would be left with an empty frame.
    if (!drawn) {
      drawn = document.querySelector(DRAWN) !== null || Date.now() - born > LOADING_MAX_MS;
      lastUse = Date.now();
      timer = setTimeout(check, drawn ? restAfterMs : 500);
      return;
    }
    const left = lastUse + restAfterMs - Date.now();
    if (left > 0) { timer = setTimeout(check, left); return; }
    timer = undefined;
    resting = true;
    window.dispatchEvent(new Event(AWAKE_EVENT));
  };
  const markUse = (): void => {
    lastUse = Date.now();
    if (timer === undefined) timer = setTimeout(check, drawn ? restAfterMs : 500);
    if (!resting) return;
    resting = false;
    // `focus`, not only the event above: the fps reading starts again on it.
    window.dispatchEvent(new Event('focus'));
  };

  for (const type of USED) {
    window.addEventListener(type, (e) => { if (e.isTrusted) markUse(); }, { passive: true, capture: true });
  }
  window.addEventListener('message', (e) => {
    const d = e.data as { source?: string; type?: string } | null;
    if (d?.source === 'topics-landing' && d.type === 'play') markUse();
  });
  markUse();
}
