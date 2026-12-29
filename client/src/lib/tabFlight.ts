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
const TAB_WAIT_MS = 300;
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

const tabInFront = () => [...document.querySelectorAll<HTMLElement>('[data-pane-id][data-focused="true"]')].find(inSight);

/** The tab as soon as it is drawn. Not by frames: a window that was covered or in
 *  the Dock has none yet, while its page is already drawing. */
function drawnTab(paneId: string): Promise<HTMLElement | undefined> {
  const find = () => homeIdsOf(paneId).map(tabNamed).find(Boolean);
  return new Promise((done) => {
    const now = find();
    if (now) { done(now); return; }
    const end = (tab: HTMLElement | undefined) => { seen.disconnect(); clearTimeout(late); done(tab); };
    const seen = new MutationObserver(() => { const tab = find(); if (tab) end(tab); });
    seen.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-active', 'data-pane-id'] });
    const late = setTimeout(() => end(tabInFront()), TAB_WAIT_MS);
  });
}

/** `empties`: it was the last tab of the window it comes from. */
export async function landFlight(flight: number, paneId: string, empties: boolean): Promise<void> {
  const tab = await drawnTab(paneId);
  const r = tab?.getBoundingClientRect();
  // Out of sight until the picture is on it. Undone at once if there is no flight.
  const arrival = tab && animateEl(tab, [{ opacity: 0 }, { opacity: 1 }], {
    duration: MOTION.fast, delay: MOTION.slow * TAB_SHOWS_AT, fill: 'backwards',
  });
  const flew = await tauriInvoke<boolean>('window_fly_home', {
    flight,
    // No place: the shell takes its picture away.
    to: { x: r?.left ?? 0, y: r?.top ?? 0, w: r?.width ?? 0, h: r?.height ?? 0, view: window.innerWidth },
    empties,
    motion: { duration: MOTION.slow, curve: curveOf(EASE.spring) },
  }).catch(() => false);
  if (flew !== true) arrival?.cancel();
}
