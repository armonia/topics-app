/**
 * A native page for an agent's card tab that no window is showing.
 *
 * A native pane exists only while some surface mounts it, so a card whose drawer
 * is closed had no WKWebView and the server fell back to its headless Chromium,
 * which some sites (Claude's sign-in among them) refuse. The server asks the
 * main window with `browser:host-background`; this module opens the view parked
 * off-screen, keeps WebKit treating it as visible, and registers as the
 * context's executor, with no React surface involved.
 *
 * SHARING WITH A REAL PANE. The view is the same one a pane mounts (same id), so
 * the host is one more holder in `nativeBrowserViews`: a pane that mounts adopts
 * the live page, and closing that pane does not close it. While a pane holds the
 * view the host steps aside; when it is alone again it parks the view and
 * registers back.
 */
import type { DelegatedOpOutcome, NativeExecutorSocketRun } from '../../hooks/nativeExecutorSocket';
import {
  beginNativeViewOpen,
  closeNativeView,
  dropNativeViewOpen,
  nativeViewHolders,
  onNativeViewHolders,
  releaseNativeViewHolder,
  retainNativeView,
  settleNativeViewOpen,
} from './nativeBrowserViews';
import { markBrowserViewDead, markBrowserViewLive } from './nativeBrowserRoster';

/** An untouched background page is let go after this long. */
export const BACKGROUND_PANE_IDLE_MS = 15 * 60_000;
/** Each one is a whole WebContent process: the least recently used goes first. */
export const BACKGROUND_PANE_MAX = 4;
/** Off any display, at a desktop size so the page lays out as on a real screen. */
const PARKED_RECT = { x: -100000, y: 0, width: 1280, height: 800 };

export interface BackgroundPaneDeps {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  windowLabel: () => string;
  startSocket: (contextId: string, runOp: (tool: string, args: unknown) => Promise<DelegatedOpOutcome>) => NativeExecutorSocketRun;
  runOp: (contextId: string, tool: string, args: unknown, pageUrl: string) => Promise<DelegatedOpOutcome>;
  idleMs?: number;
  max?: number;
}

export interface BackgroundPaneHosts {
  /** Open (or keep) the background page of a context and register as its executor. */
  host(contextId: string, url: string): Promise<void>;
  /** Let go of one context; closes the view if no pane holds it. */
  release(contextId: string): void;
  releaseWhere(match: (contextId: string) => boolean): void;
  hosted(): string[];
}

interface Entry {
  url: string;
  run: NativeExecutorSocketRun | null;
  idle: ReturnType<typeof setTimeout> | null;
  unsubscribe: () => void;
}

export function createBackgroundPaneHosts(deps: BackgroundPaneDeps): BackgroundPaneHosts {
  // Insertion order is the LRU order: `touch` moves an entry to the end.
  const entries = new Map<string, Entry>();
  const idleMs = deps.idleMs ?? BACKGROUND_PANE_IDLE_MS;
  const max = deps.max ?? BACKGROUND_PANE_MAX;

  const alone = (id: string): boolean => nativeViewHolders(id) <= 1;
  const quiet = (p: Promise<unknown>): void => { void p.catch(() => {}); };

  /**
   * `browser_open` creates the view, or keeps the live page as it is (it never
   * navigates one) and moves it to the parked rect. So it is safe before every
   * op, and it rebuilds a view that something else closed.
   */
  async function park(id: string, entry: Entry): Promise<void> {
    const open = beginNativeViewOpen(id);
    try {
      await deps.invoke('browser_open', { id, url: entry.url, ...PARKED_RECT, isolate: true, windowLabel: deps.windowLabel() });
    } catch (err) {
      dropNativeViewOpen(open);
      throw err;
    }
    if (!settleNativeViewOpen(open, deps.invoke)) throw new Error('the background page was closed while opening');
    // Re-asked after each await: a released page must not be held again, and a
    // pane that took the view over owns its bounds.
    const ours = (): boolean => entries.get(id) === entry && alone(id);
    if (!ours()) return;
    await deps.invoke('browser_set_bounds', { id, ...PARKED_RECT });
    if (!ours()) return;
    // The hold turns occlusion detection off; hiding and showing afterwards makes
    // WebKit re-read the page's visibility. A shell without the command still works.
    await deps.invoke('browser_background_hold', { id, hold: true }).catch(() => {});
    if (!ours()) return;
    // Never split: a page left hidden would stay so.
    await deps.invoke('browser_set_visible', { id, visible: false });
    await deps.invoke('browser_set_visible', { id, visible: true });
  }

  function touch(id: string, entry: Entry): void {
    entries.delete(id);
    entries.set(id, entry);
    if (entry.idle) clearTimeout(entry.idle);
    entry.idle = setTimeout(() => {
      // A pane on screen is using the page: not idle, ask again later.
      if (!alone(id)) { touch(id, entry); return; }
      release(id);
    }, idleMs);
  }

  function connect(id: string, entry: Entry): void {
    entry.run?.stop();
    entry.run = deps.startSocket(id, async (tool, args) => {
      touch(id, entry);
      if (alone(id)) await park(id, entry);
      // Read from the page itself: `location` cannot be spoofed by its scripts.
      const href = await deps.invoke('browser_eval_js', { id, js: 'location.href' }).catch(() => '');
      if (typeof href === 'string' && /^(https?:|file:)/.test(href)) entry.url = href;
      return deps.runOp(id, tool, args, entry.url);
    });
  }

  function release(id: string): void {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    if (entry.idle) clearTimeout(entry.idle);
    entry.unsubscribe();
    // Said before closing: a socket that just dies is waited for by the server.
    entry.run?.sendText(JSON.stringify({ type: 'release_native_executor' }));
    entry.run?.stop();
    quiet(deps.invoke('browser_background_hold', { id, hold: false }));
    if (releaseNativeViewHolder(id) > 0) return;
    markBrowserViewDead(id);
    quiet(closeNativeView(id, deps.invoke));
  }

  async function host(id: string, url: string): Promise<void> {
    const known = entries.get(id);
    if (known) {
      // Asked again: the server has no executor for it, so register afresh.
      touch(id, known);
      // A pane holding the view is the executor: registering would only be refused.
      if (!alone(id)) return;
      await park(id, known);
      if (entries.get(id) === known && alone(id)) connect(id, known);
      return;
    }
    const entry: Entry = { url: url || 'about:blank', run: null, idle: null, unsubscribe: () => {} };
    retainNativeView(id);
    markBrowserViewLive(id);
    let wasAlone = alone(id);
    entry.unsubscribe = onNativeViewHolders(id, (holders) => {
      const nowAlone = holders <= 1;
      if (nowAlone === wasAlone) return;
      wasAlone = nowAlone;
      if (!nowAlone) {
        // A pane took the page: its executor replaces ours.
        entry.run?.stop();
        entry.run = null;
        return;
      }
      // Back after the unmount that released it has finished.
      queueMicrotask(() => {
        if (entries.get(id) !== entry || !alone(id)) return;
        quiet(park(id, entry).then(() => { if (entries.get(id) === entry && alone(id)) connect(id, entry); }));
      });
    });
    touch(id, entry);
    for (const oldest of [...entries.keys()].slice(0, Math.max(0, entries.size - max))) release(oldest);
    if (!wasAlone) return;
    try {
      await park(id, entry);
    } catch (err) {
      release(id);
      throw err;
    }
    if (entries.get(id) === entry && alone(id)) connect(id, entry);
  }

  return {
    host,
    release,
    releaseWhere(match) {
      for (const id of [...entries.keys()]) if (match(id)) release(id);
    },
    hosted: () => [...entries.keys()],
  };
}
