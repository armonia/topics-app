/**
 * The landing of a tab brought back from its own window (WINDOW-10).
 *
 * The shell holds a picture of that window and asks nothing: this page takes the
 * tab first, as ever, then says where it drew it, and the picture flies there. The
 * tab in the strip shows as the picture fades on it. Whatever does not answer only
 * means no flight: the tab and its chat are already here.
 */
import { EASE, MOTION, animateEl } from './motion';
import { tauriInvoke } from './shell/tauri';

/** Past this the picture goes to the tab as it is, or to the one in front if its
 *  own is not drawn: a project that has still to load can take longer. */
const TAB_WAIT_MS = 300;
/** A tab that has not moved for this long is in its place. */
const STILL_MS = 45;
/** Alone in its strip it waits longer: a project that has just loaded draws the tab
 *  first, and the others, which push it along, about 100 ms later. */
const STILL_ALONE_MS = 120;
const LOOK_EVERY_MS = 15;
/** The tab stays out of sight for this long at most, whatever the shell does. */
const HIDDEN_MAX_MS = 600;
/** The picture starts to fade here, on the tab already (`FADE_FROM` in window_flight.rs). */
export const TAB_SHOWS_AT = 0.55;

/** The four numbers of a CSS `cubic-bezier(...)`. */
export function curveOf(easing: string): number[] {
  return (easing.match(/-?\d*\.?\d+/g) ?? []).map(Number);
}

/** The ids a tab can have in the window it comes back to: a project's chat is
 *  `chat:<topic>` inside its project. */
export function homeIdsOf(paneId: string): string[] {
  return [paneId, `chat:${paneId}`];
}

const inSight = (el: Element) => {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
};

const tabNamed = (id: string) =>
  [...document.querySelectorAll<HTMLElement>(`[data-pane-id="${CSS.escape(id)}"][data-active="true"]`)].find(inSight);

const isAlone = (tab: HTMLElement) => (tab.parentElement?.querySelectorAll('[data-pane-id]').length ?? 0) < 2;

const tabInFront = () => [...document.querySelectorAll<HTMLElement>('[data-pane-id][data-focused="true"]')].find(inSight);

/** Not by frames: a window that was covered or in the Dock has none yet, while its
 *  page is already drawing. */
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** `empties`: it was the last tab of the window it comes from. */
export async function landFlight(flight: number, paneId: string, empties: boolean): Promise<void> {
  const asked = performance.now();
  // Out of sight until the picture is on it: each element that draws it, before it
  // is ever painted. The end of its time shows it again, whatever happened.
  const hidden = new Map<HTMLElement, Animation | null>();
  const look = () => {
    const tab = homeIdsOf(paneId).map(tabNamed).find(Boolean);
    if (tab && !hidden.has(tab)) hidden.set(tab, animateEl(tab, [{ opacity: 0 }, { opacity: 0 }], { duration: HIDDEN_MAX_MS }));
    return tab;
  };
  const watcher = new MutationObserver(look);
  watcher.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-active', 'data-pane-id'] });
  let tab = look();
  let place = tab?.getBoundingClientRect();
  let since = asked;
  const isStill = () => !!tab && !!place && performance.now() - since >= (isAlone(tab) ? STILL_ALONE_MS : STILL_MS);
  while (performance.now() - asked < TAB_WAIT_MS && !isStill()) {
    await pause(LOOK_EVERY_MS);
    tab = look();
    const now = tab?.getBoundingClientRect();
    if (!now || !place || now.left !== place.left || now.top !== place.top) since = performance.now();
    place = now;
  }
  watcher.disconnect();
  tab ??= tabInFront();
  place = tab?.getBoundingClientRect();
  const flew = await tauriInvoke<boolean>('window_fly_home', {
    flight,
    // No place: the shell takes its picture away.
    to: { x: place?.left ?? 0, y: place?.top ?? 0, w: place?.width ?? 0, h: place?.height ?? 0, view: window.innerWidth },
    empties,
    motion: { duration: MOTION.slow, curve: curveOf(EASE.spring) },
  }).catch(() => false);
  if (flew === true && tab && hidden.get(tab)?.playState === 'running') {
    animateEl(tab, [{ opacity: 0 }, { opacity: 1 }], { duration: MOTION.fast, delay: MOTION.slow * TAB_SHOWS_AT, fill: 'backwards' });
  }
  for (const wait of hidden.values()) wait?.cancel();
}
