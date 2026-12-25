/**
 * THE ONE HOST OF THE FORMS THAT LIVE WHERE THEY ARE USED.
 *
 * AI providers belong to the model selector, the MCP tools to the composer, the
 * calendar to the pinned calendar tile (SETHOME-01). Each of those homes may be
 * unmounted when someone asks for it (no chat open, no calendar pinned), and
 * three copies of a popover that holds a form would be three ways to get Escape
 * or a confirm wrong. So the homes only say WHERE (the element the panel hangs
 * from) and this host draws the panel:
 *
 *  · ANCHORED, on the desktop, when the door hands over an element or the home
 *    is on screen (`data-home-anchor`): a popover beside it, ~420 px wide, the
 *    body scrolling inside under the menu's own cap.
 *  · Providers and keys is not a panel beside the selector any more but a
 *    level of it (model selector revision 2026-10-04, §5.1): the request goes
 *    to the model chip on screen (the focused pane's first), which opens its
 *    selector on that level; with no chip, a centred sheet as wide as the
 *    selector.
 *  · A CENTRED SHEET, on the desktop, when nothing of the home is mounted (the
 *    palette with no chat open).
 *  · A BOTTOM SHEET on the phone, either way: that is how every popover of the
 *    app opens under 768 px.
 *
 * The plan, the machines, the look and the notifications are the user menu's own
 * levels: a request for them is passed on to `openUserMenu`.
 *
 * What makes a form work inside a popover (typing, a `Select`, a confirm asked
 * from inside, Escape closing only the panel, the focus going back to the
 * trigger) is the same frame the user menu's form levels use
 * (`FormPanelFrame`), on the same `Menu` primitive.
 */
import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { ErrorBoundary } from '../Shared/ErrorBoundary';
import { useT } from '@/hooks/useT';
import { onBeforeBundleReload } from '@/lib/devBundleReload';
import { POPOVER_SURFACE, Z_POPOVER } from '@/lib/popoverStyles';
import { closeAllPopovers, closePopoversAround } from '@/lib/popoverRegistry';
import {
  HOME_ANCHOR_ATTR, HOME_ANCHOR_FOCUSED_ATTR, OPEN_HOME_EVENT, OPEN_MODEL_SELECTOR_EVENT, isPanelHome,
  type OpenHomeDetail, type OpenModelSelectorDetail, type PanelHome,
} from '@/lib/openHome';
import { openUserMenu, type UserMenuLevel } from '@/lib/openUserMenu';
import type { HomeRequest } from './HomePanel';

// The panel, its frame and the forms load the first time a home is asked for:
// this listener is all the app's first paint carries.
const HomePanel = lazy(async () => {
  const { HomePanel: Panel } = await import('./HomePanel');
  return { default: Panel };
});

/** The user menu's level for the homes that are levels of it. */
const MENU_LEVEL: Record<Exclude<OpenHomeDetail['home'], PanelHome>, UserMenuLevel> = {
  plan: 'plan',
  machines: 'nodes',
  appearance: 'appearance',
  notifications: 'notifications',
};

/**
 * The home's own element, when one is ON SCREEN: the first whose box meets the
 * window. Being laid out is not enough: the collapsed sidebar slides off with
 * a transform (`translateX(-100%)`), so the pinned calendar tile keeps its
 * client rects at x -250, and the panel hung from it, and Escape gave the
 * focus to a tile nobody can see.
 *
 * The FOCUSED pane's first: with two chats on screen there are two «+» and two
 * model chips, and the first in the document is the left pane's, whichever
 * pane the person is in (`HOME_ANCHOR_FOCUSED_ATTR`).
 */
function mountedAnchor(home: PanelHome): HTMLElement | null {
  const visible = Array.from(document.querySelectorAll<HTMLElement>(`[${HOME_ANCHOR_ATTR}~="${home}"]`))
    .filter((el) => onScreen(el.getBoundingClientRect()));
  return visible.find((el) => el.hasAttribute(HOME_ANCHOR_FOCUSED_ATTR)) ?? visible[0] ?? null;
}

/** Its middle is inside the window: a sliver left by a slide does not count. */
function onScreen(r: DOMRect): boolean {
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  return r.width > 0 && r.height > 0 && x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight;
}

export function HomePanelHost() {
  const [request, setRequest] = useState<HomeRequest | null>(null);
  const close = useCallback(() => setRequest(null), []);

  useEffect(() => {
    const onRequest = (e: Event) => {
      const detail = (e as CustomEvent<OpenHomeDetail>).detail;
      if (!detail) return;
      if (!isPanelHome(detail.home)) {
        openUserMenu(MENU_LEVEL[detail.home]);
        return;
      }
      if (detail.home === 'providers') {
        // To the chip, if one is on screen: the one that asked, else the
        // focused pane's. It says it took the request by preventing it.
        const asked = detail.anchor?.isConnected && detail.anchor.matches(`[${HOME_ANCHOR_ATTR}~="providers"]`) ? detail.anchor : null;
        const chip = asked ?? mountedAnchor('providers');
        const returnFocus = detail.returnFocus?.isConnected ? detail.returnFocus : detail.anchor?.isConnected && detail.anchor !== chip ? detail.anchor : null;
        if (chip) {
          closePopoversAround(chip);
          const handed = new CustomEvent<OpenModelSelectorDetail>(OPEN_MODEL_SELECTOR_EVENT, {
            cancelable: true,
            detail: { level: detail.account ? 'account' : 'providers', account: detail.account, returnFocus },
          });
          chip.dispatchEvent(handed);
          if (handed.defaultPrevented) return;
        }
        closeAllPopovers();
        setRequest((r) => ({ home: 'providers', anchor: null, returnFocus, providers: detail.account ? { account: detail.account } : undefined, n: (r?.n ?? 0) + 1 }));
        return;
      }
      const anchor = detail.anchor?.isConnected ? detail.anchor : mountedAnchor(detail.home);
      // The menu that held the door (the model selector, the «+», the tile's
      // menu) goes away first: its trigger is the anchor, so the registry
      // would otherwise take this panel for its child and keep both open. A
      // menu that holds the anchor in its body stays (the board settings
      // around their model selector): it is the panel's parent.
      if (anchor) closePopoversAround(anchor);
      else closeAllPopovers();
      const returnFocus = detail.returnFocus?.isConnected ? detail.returnFocus : null;
      setRequest((r) => ({ home: detail.home as PanelHome, anchor, returnFocus, n: (r?.n ?? 0) + 1 }));
    };
    window.addEventListener(OPEN_HOME_EVENT, onRequest);
    return () => window.removeEventListener(OPEN_HOME_EVENT, onRequest);
  }, []);

  // A reload asked while a panel is up (its «Ricarica») comes back with it
  // open: `useOpenHomeFromUrl` reads the parameter.
  const home = request?.home;
  useEffect(() => {
    if (!home) return;
    return onBeforeBundleReload(() => {
      const url = new URL(window.location.href);
      url.searchParams.set('home', home);
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    });
  }, [home]);

  if (!request) return null;
  // ITS OWN NET, like the other panels: without it a panel whose chunk did not
  // load went up to the app's boundary and took the sidebar with it.
  return (
    <ErrorBoundary key={request.n} fallbackMessageKey="crash.settings" frame={(fallback) => <FailedPanel onClose={close}>{fallback}</FailedPanel>}>
      <Suspense fallback={null}>
        <HomePanel request={request} onClose={close} />
      </Suspense>
    </ErrorBoundary>
  );
}

/** Where a panel that could not be drawn says so: a box of the panel's width,
 *  made of what is already loaded (the panel's own frame may be what failed). */
function FailedPanel({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const tr = useT();
  return (
    <div
      role="dialog"
      data-testid="home-panel-failed"
      className={`${POPOVER_SURFACE} fixed left-1/2 top-[12vh] w-[min(420px,calc(100vw-2rem))] -translate-x-1/2`}
      style={{ zIndex: Z_POPOVER }}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label={tr('common.close')}
        title={tr('common.close')}
        className="absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded text-app-text-tertiary hover:bg-app-hover hover:text-app-text coarse:h-11 coarse:w-11"
      >
        <X size={14} />
      </button>
      {children}
    </div>
  );
}

