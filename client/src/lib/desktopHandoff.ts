/**
 * Should this page offer its link to the desktop app (OSLINK-02)? Only a
 * permalink that just arrived from another program, in a browser on a Mac.
 */
import { parseTabPath } from '../../../shared/tab-link';

export const OPEN_IN_APP_PATH = '/api/tabs/open-in-app';

/** The path to hand over, or `null` when the page stays in the browser. */
export function desktopHandoffPath(win: Window, inDesktopShell: boolean): string | null {
  if (inDesktopShell) return null;
  const { userAgent, maxTouchPoints } = win.navigator;
  // An iPad says "Macintosh" too, but it has a touch screen; a headless browser is an agent's.
  if (!/Macintosh/.test(userAgent) || maxTouchPoints > 1 || /Headless/.test(userAgent)) return null;
  const { pathname, search } = win.location;
  if (!parseTabPath(pathname, search)) return null;
  // A link from outside opens a tab with no past. A reload, or a route reached by
  // browsing inside Topics, is somebody already using the browser.
  const [navigation] = win.performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  if (win.history.length !== 1 || navigation?.type !== 'navigate') return null;
  // A new tab opened from Topics has no past either: its referrer gives it away.
  if (win.document.referrer.startsWith(`${win.location.origin}/`)) return null;
  return pathname + search;
}

/** `true` when the app took the link. Any failure leaves the page here. */
export async function askDesktopApp(path: string): Promise<boolean> {
  try {
    const res = await fetch(OPEN_IN_APP_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
      signal: AbortSignal.timeout(2500),
    });
    return res.ok && (await res.json()).opened === true;
  } catch {
    return false;
  }
}
