/**
 * The native page of an agent that no window is showing.
 *
 * A native pane exists only while some surface mounts it, so a card whose drawer
 * is closed, or a chat nobody opened, had no WKWebView and the server fell back to
 * its headless Chromium, which some sites (Claude's sign-in among them) refuse.
 * This module opens the view parked off-screen, keeps WebKit treating it as
 * visible, and registers as the context's executor, with no React surface involved.
 *
 * WHICH pages, how many and for how long is not decided here: that is
 * `state/offScreenAgentPages`, one list for every page off screen, and `follow`
 * makes the views match it.
 *
 * SHARING WITH A REAL PANE. The view is the same one a pane mounts (same id), so
 * the host is one more holder in `nativeBrowserViews`: a pane that mounts adopts
 * the live page, and closing that pane does not close it. While a pane holds the
 * view the host steps aside and ends its hold (the server asks for one again while
 * the agent works); when it is alone again it parks the view and registers back.
 */
import type { DelegatedOpOutcome, NativeExecutorSocketRun } from '../../hooks/nativeExecutorSocket';
import {
  beginNativeViewOpen,
  closeNativeView,
  deferCloseToMove,
  dropNativeViewOpen,
  movingNativeViews,
  nativeViewHolders,
  onNativeViewHolders,
  releaseNativeViewHolder,
  retainNativeView,
  settleNativeViewOpen,
  takeNativeViewMove,
} from './nativeBrowserViews';
import { normalizeUrl } from '../browserNavUrl';
import { isPageBornMuted, notePageBorn } from '../../state/pageAudio';
import { markBrowserViewDead, markBrowserViewLive, markBrowserViewUnattended } from './nativeBrowserRoster';

/** An eval's string: WebView2 and WebKitGTK hand it back quoted, WKWebView as it is. */
export function pageText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  if (!raw.startsWith('"')) return raw;
  try { return String(JSON.parse(raw)); } catch { return raw; }
}

/**
 * A navigation asked for by another device watching the page.
 *
 * It goes through `normalizeUrl` like a pane's own `navigate`: a file of ours
 * arrives without an origin (`/api/media?path=...`), and the shell refuses an
 * address with no host. The new place is told at once, because the server skips
 * a request for the page it believes is already shown, and a sandboxed page
 * (every local HTML file) never answers `location.href`.
 */
export async function navigateHostedPage(
  deps: { invoke: BackgroundPaneDeps['invoke']; onNavigated: (url: string | null) => void },
  id: string,
  action: 'navigate' | 'back' | 'forward' | 'reload',
  target?: string,
): Promise<void> {
  if (action === 'navigate' && !target) return;
  const url = target && action === 'navigate' ? normalizeUrl(target) : null;
  try {
    await deps.invoke(`browser_${action}`, url === null ? { id } : { id, url });
  } catch (e) {
    console.warn(`[background-page] ${action} refused for ${id}`, e);
    return;
  }
  deps.onNavigated(url);
}

/** Off any display, at a desktop size so the page lays out as on a real screen. */
const PARKED_SIZE = { width: 1280, height: 800 };
const PARKED_AT = { x: -100000, y: 0 };
type Size = typeof PARKED_SIZE;

export interface HostedPage {
  contextId: string;
  url: string;
  /** A card's tab, not a page filed in a chat's window. */
  card?: unknown;
}

/** What the executor's socket needs of the page it serves. */
export interface HostedPageSeat {
  runOp: (tool: string, args: unknown) => Promise<DelegatedOpOutcome>;
  /** A device watching the page asks for its own size; null = the parked one. */
  setViewport: (size: Size | null) => void;
  /** Another executor serves the context: this page has no use. */
  onRejected: () => void;
}

export interface BackgroundPaneDeps {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  windowLabel: () => string;
  startSocket: (page: HostedPage, seat: HostedPageSeat) => NativeExecutorSocketRun;
  runOp: (contextId: string, tool: string, args: unknown, pageUrl: string) => Promise<DelegatedOpOutcome>;
  /** The page cannot be hosted, or another app has it. */
  onLost: (contextId: string) => void;
}

export interface BackgroundPaneHosts {
  /** Open (or keep) the background page of a context and register as its executor. */
  host(page: HostedPage): Promise<void>;
  /** Host the pages of the list that are not, let go of the ones that left it. */
  follow(pages: readonly HostedPage[]): void;
  /** Keep the page as it is, asleep and with no executor, until it is hosted again. */
  rest(contextId: string): void;
  /** Let go of one context; closes the view if no pane holds it. */
  release(contextId: string): void;
  hosted(): string[];
}

interface Entry {
  page: HostedPage;
  size: Size;
  run: NativeExecutorSocketRun | null;
  resting: boolean;
  unsubscribe: () => void;
}

export function createBackgroundPaneHosts(deps: BackgroundPaneDeps): BackgroundPaneHosts {
  const entries = new Map<string, Entry>();

  const alone = (id: string): boolean => nativeViewHolders(id) <= 1;
  const quiet = (p: Promise<unknown>): void => { void p.catch(() => {}); };
  const hold = (id: string, on: boolean): Promise<unknown> => deps.invoke('browser_background_hold', { id, hold: on });

  /**
   * `browser_open` creates the view, or keeps the live page as it is (it never
   * navigates one) and moves it to the parked rect. So it is safe before every
   * op, and it rebuilds a view that something else closed.
   */
  async function park(id: string, entry: Entry): Promise<void> {
    const rect = { ...PARKED_AT, ...entry.size };
    const open = beginNativeViewOpen(id);
    try {
      notePageBorn(id, await deps.invoke('browser_open', { id, url: entry.page.url, ...rect, isolate: true, windowLabel: deps.windowLabel(), muted: isPageBornMuted(id) }));
    } catch (err) {
      dropNativeViewOpen(open);
      throw err;
    }
    if (!settleNativeViewOpen(open, deps.invoke)) throw new Error('the background page was closed while opening');
    // Re-asked after each await: a released page must not be held again, and a
    // pane that took the view over owns its bounds.
    const ours = (): boolean => entries.get(id) === entry && !entry.resting && alone(id);
    if (!ours()) return;
    await deps.invoke('browser_set_bounds', { id, ...rect });
    if (!ours()) return;
    // The hold turns occlusion detection off; hiding and showing afterwards makes
    // WebKit re-read the page's visibility. A shell without the command still works.
    await hold(id, true).catch(() => {});
    if (!ours()) {
      // Released while the hold was on its way: the shell may have taken it last.
      quiet(hold(id, false));
      return;
    }
    // Never split: a page left hidden would stay so.
    await deps.invoke('browser_set_visible', { id, visible: false });
    await deps.invoke('browser_set_visible', { id, visible: true });
  }

  function connect(id: string, entry: Entry): void {
    entry.run?.stop();
    entry.run = deps.startSocket(entry.page, {
      runOp: async (tool, args) => {
        if (alone(id)) await park(id, entry);
        // Read from the page itself: `location` cannot be spoofed by its scripts.
        const href = pageText(await deps.invoke('browser_eval_js', { id, js: 'location.href' }).catch(() => ''));
        if (/^(https?:|file:)/.test(href)) entry.page = { ...entry.page, url: href };
        return deps.runOp(id, tool, args, entry.page.url);
      },
      setViewport: (size) => {
        entry.size = size ?? PARKED_SIZE;
        if (alone(id)) quiet(deps.invoke('browser_set_bounds', { id, ...PARKED_AT, ...entry.size }));
      },
      onRejected: () => { if (entries.get(id) === entry && alone(id)) lose(id); },
    });
  }

  function lose(id: string): void {
    release(id);
    deps.onLost(id);
  }

  function release(id: string): void {
    const entry = entries.get(id);
    if (!entry) return;
    const paneTookIt = !alone(id);
    entries.delete(id);
    entry.unsubscribe();
    // Said before closing: a socket that just dies is waited for by the server.
    // On its way to a pane the page is back in a moment, and waiting is right.
    if (!movingNativeViews().includes(id)) entry.run?.sendText(JSON.stringify({ type: 'release_native_executor' }));
    entry.run?.stop();
    markBrowserViewUnattended(id, false);
    if (!paneTookIt) quiet(hold(id, false));
    if (releaseNativeViewHolder(id) > 0) return;
    markBrowserViewDead(id);
    // Only if it still lives in this window: another one may have taken it.
    const close = (): void => {
      if (nativeViewHolders(id) === 0) quiet(closeNativeView(id, deps.invoke, deps.windowLabel()));
    };
    if (!deferCloseToMove(id, close)) close();
  }

  /** Hidden, so its own timers stop too; `park` shows it again. */
  function sleep(id: string, entry: Entry): void {
    quiet(hold(id, false));
    quiet(deps.invoke('browser_set_bounds', { id, ...PARKED_AT, ...entry.size }));
    quiet(deps.invoke('browser_set_visible', { id, visible: false }));
  }

  function rest(id: string): void {
    const entry = entries.get(id);
    if (!entry || entry.resting) return;
    entry.resting = true;
    if (!alone(id)) return;
    // The server asks again when a turn needs it: a dead socket would be waited for.
    entry.run?.sendText(JSON.stringify({ type: 'release_native_executor' }));
    entry.run?.stop();
    entry.run = null;
    sleep(id, entry);
  }

  async function settle(id: string, entry: Entry): Promise<void> {
    await park(id, entry);
    if (entries.get(id) === entry && !entry.resting && alone(id)) connect(id, entry);
  }

  async function host(page: HostedPage): Promise<void> {
    const id = page.contextId;
    const known = entries.get(id);
    if (known) {
      known.resting = false;
      // Asked again: the server has no executor for it, so register afresh.
      // A pane holding the view is the executor: registering would only be refused.
      if (alone(id)) await settle(id, known);
      return;
    }
    const entry: Entry = { page: { ...page, url: page.url || 'about:blank' }, size: PARKED_SIZE, run: null, resting: false, unsubscribe: () => {} };
    entries.set(id, entry);
    // Coming from a pane that let go of it: the move has landed here.
    takeNativeViewMove(id);
    retainNativeView(id);
    markBrowserViewLive(id);
    let wasAlone = alone(id);
    markBrowserViewUnattended(id, wasAlone);
    entry.unsubscribe = onNativeViewHolders(id, (holders) => {
      const nowAlone = holders <= 1;
      if (nowAlone === wasAlone) return;
      wasAlone = nowAlone;
      markBrowserViewUnattended(id, nowAlone);
      if (!nowAlone) {
        // A pane took the page: its executor replaces ours, and a page somebody
        // mounts sleeps with the window like any other.
        entry.run?.stop();
        entry.run = null;
        quiet(hold(id, false));
        return;
      }
      // Back after the unmount that released it has finished.
      queueMicrotask(() => {
        if (entries.get(id) !== entry || !alone(id)) return;
        if (entry.resting) sleep(id, entry);
        else quiet(settle(id, entry));
      });
    });
    if (!wasAlone) return;
    try {
      await settle(id, entry);
    } catch (err) {
      if (entries.get(id) === entry) lose(id);
      throw err;
    }
  }

  return {
    host,
    follow(pages) {
      const wanted = new Set(pages.map((p) => p.contextId));
      for (const id of [...entries.keys()]) if (!wanted.has(id)) release(id);
      for (const page of pages) {
        if (entries.has(page.contextId)) continue;
        void host(page).catch((err: unknown) => console.warn(`[background-browser] ${page.contextId}:`, err));
      }
    },
    rest,
    release,
    hosted: () => [...entries.keys()],
  };
}
