/**
 * The address of a part of the page inside it, and the way there. What stands
 * above a part grows as its reads answer, and a centred or unheld scroll would
 * leave the reader somewhere else (WebKit keeps no scroll anchor): the TOP of
 * the part is held for a moment. A wheel, a finger, a click or a key ends it.
 */
export const partId = (id: string) => `settings-system-part-${id}`;

/** Long enough for the reads a part starts when it comes on screen. */
const HELD_MS = 2500;
const HANDS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
let release: (() => void) | null = null;

/** The first part of a page is reached with the page's title above it: at its own top the title was cut in half by the bar. */
export function showPart(part: HTMLElement, behavior: ScrollBehavior): void {
  const page = part.parentElement?.querySelector(':scope > nav + *') === part ? part.closest('section[aria-label]') : null;
  (page ?? part).scrollIntoView({ block: 'start', behavior });
}

export function jumpToPart(id: string): void {
  release?.();
  const part = document.getElementById(partId(id));
  const column = part?.parentElement;
  if (!part || !column) return;
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  showPart(part, still ? 'auto' : 'smooth');
  let first = true;
  const watch = new ResizeObserver(() => {
    // The first call is the observer's own hello, not a change of height.
    if (first) first = false; else showPart(part, 'auto');
  });
  const stop = () => {
    watch.disconnect();
    clearTimeout(timer);
    for (const type of HANDS) window.removeEventListener(type, stop, true);
    release = null;
  };
  const timer = setTimeout(stop, HELD_MS);
  for (const type of HANDS) window.addEventListener(type, stop, { capture: true, passive: true });
  watch.observe(column);
  release = stop;
}
