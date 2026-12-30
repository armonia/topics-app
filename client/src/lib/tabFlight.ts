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

/** Past this the picture goes to the tab in front, whichever it is: a project that
 *  has still to load can take longer to draw its own. */
const TAB_WAIT_MS = 500;
const LOOK_EVERY_MS = 15;
/** The picture waits this long for the conversation to take the place of the grey
 *  rows of an opening chat: it must come down on what is really there. */
const CONTENT_WAIT_MS = 450;
/** While the picture flies the tabs before this one can still be opening up, and push
 *  it along by 200 px: the picture is told, and bends. */
const FOLLOW_EVERY_MS = 40;
/** The tab stays out of sight for this long at most, whatever the shell does. */
const HIDDEN_MAX_MS = 900;
/** The picture starts to fade here, on the tab already (`FADE_FROM` in window_flight_picture.rs). */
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

const tabInFront = () => [...document.querySelectorAll<HTMLElement>('[data-pane-id][data-focused="true"]')].find(inSight);

const isGrey = () => [...document.querySelectorAll('[data-testid="chat-skeleton"]')].some(inSight);

/** Not by frames: a window that was covered or in the Dock has none yet, while its
 *  page is already drawing. */
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export async function landFlight(flight: number, paneId: string): Promise<void> {
  const asked = performance.now();
  /** For the shell's line about this flight: when each thing was seen, in ms since 1970. */
  const seen: Record<string, number> = { told: Date.now() };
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
  while (!tab && performance.now() - asked < TAB_WAIT_MS) {
    await pause(LOOK_EVERY_MS);
    tab = look();
  }
  watcher.disconnect();
  if (tab) seen.tab = Date.now();
  const drawn = performance.now();
  while (isGrey() && performance.now() - drawn < CONTENT_WAIT_MS) await pause(LOOK_EVERY_MS);
  seen[isGrey() ? 'still grey' : 'content'] = Date.now();
  tab = look() ?? tab ?? tabInFront();
  let place = tab?.getBoundingClientRect();
  const goTo = (r: DOMRect | undefined) => tauriInvoke<boolean>('window_fly_home', {
    flight,
    // No place: the shell takes its picture away.
    to: { x: r?.left ?? 0, y: r?.top ?? 0, w: r?.width ?? 0, h: r?.height ?? 0, view: window.innerWidth },
    seen,
    motion: { duration: MOTION.slow, curve: curveOf(EASE.spring) },
  }).catch(() => false);
  const flew = (await goTo(place)) === true;
  const took = performance.now();
  if (flew && tab && hidden.get(tab)?.playState === 'running') {
    animateEl(tab, [{ opacity: 0 }, { opacity: 1 }], { duration: MOTION.fast, delay: MOTION.slow * TAB_SHOWS_AT, fill: 'backwards' });
  }
  for (const wait of hidden.values()) wait?.cancel();
  while (flew && performance.now() - took < MOTION.slow - FOLLOW_EVERY_MS) {
    await pause(FOLLOW_EVERY_MS);
    const now = tab?.isConnected && inSight(tab) ? tab.getBoundingClientRect() : place;
    if (!now || !place || (now.left === place.left && now.top === place.top)) continue;
    place = now;
    void goTo(now);
  }
}
