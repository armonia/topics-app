import { useLayoutEffect, useRef, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from 'react';
import { NoticeSources } from '../components/System/NoticeSources';
import { SystemNoticeBar } from '../components/System/SystemNoticeBar';
import { ErrorBoundary } from '../components/Shared/ErrorBoundary';
import { NewTabButton } from '../components/Shared/NewTabButton';
import { openNewTab } from '../lib/openNewTab';
import { SidebarStatusBar, MobileTransportBand } from '../components/Sidebar/SidebarStatusBar';
import { useImmersiveDetail } from '../state/immersiveDetail';
import { MOBILE_BAR_HEIGHT, MobileChromeBar } from '../components/Sidebar/MobileChromeBar';
import { mobileDrawerStyle } from '../hooks/useSidebarSwipe';
import type { useMenuPreferences } from '../hooks/useUserMenuHost';
import type { useWebSocket } from '../hooks/useWebSocket';
import { useOnScreenKeyboard } from '../lib/onScreenKeyboard';
import { OPEN_INBOX_EVENT } from '../lib/inboxEvents';
import { COLUMN_GAP, ROW_INSET, SIDEBAR_FLOAT_GROUND, SIDEBAR_SCROLL_BOTTOM_PROPERTY, SIDEBAR_SCROLL_TOP_PROPERTY, TAB_BUTTON_PX, chromeRowPx } from '../lib/selectionStyles';
import { NEXT_WAITING_EVENT } from '../state/waitingQueue';
import { SidebarHeader } from './SidebarHeader';
import type { TopicsMenuState } from './useTopicsMenu';

interface AppSidebarProps {
  sidebarRef: RefObject<HTMLDivElement | null>;
  sidebarContentRef: RefObject<HTMLDivElement | null>;
  isMobile: boolean;
  /** The tabs have a strip on top: the header keeps the strip's 40 row. */
  tabStrip: boolean;
  sidebarCollapsed: boolean;
  /** Collapses the column, from the toggle in its header. */
  onToggleSidebar: () => void;
  sidebarWidth: number;
  floatingSplits: boolean;
  topicsMenu: TopicsMenuState;
  wsStatus: ReturnType<typeof useWebSocket>['status'];
  topicsError: string | null;
  onWSMessage: ReturnType<typeof useWebSocket>['onMessage'];
  menuPreferences: ReturnType<typeof useMenuPreferences>;
  setSearchScope: Dispatch<SetStateAction<'all' | 'files' | 'projects' | 'history'>>;
  setShowSearch: Dispatch<SetStateAction<boolean>>;
  setShowChangelogFromMenu: Dispatch<SetStateAction<string | null>>;
  handleQuickCreateTopic: () => unknown;
  boardInFront: boolean;
  /** Phone: the screen behind the drawer is a chat, which has no row of buttons (MOBILE-CHROME-17). */
  chatInFront: boolean;
  handleMobileBoardToggle: () => void;
  waitingCount: number;
  /** The topic tree (or its skeleton), drawn inside the scrolling list slot. */
  children: ReactNode;
}

/** Where the coloured number of the row under the pointer or the focus stands at the very end, its circle goes before it (index.css). */
function placeCircle({ target }: { target: EventTarget }) {
  const row = (target as Element).closest<HTMLElement>('.row-card');
  if (!row) return;
  const { right } = row.getBoundingClientRect();
  const sign = row.querySelector(':scope:not(.nav-tile, :has(> .row-counts)) .state-sign:not([data-state="working"])')?.getBoundingClientRect();
  const rail = row.querySelector(':scope > .row-actions[data-stop]') ? 60 : 32;
  const last = !!sign && right - sign.right < rail;
  row.toggleAttribute('data-number-last', last);
  if (!last) return;
  row.style.setProperty('--number', `${right - sign.left}px`);
  row.style.setProperty('--fade', `${right - sign.left + rail - 8}px`);
}

/**
 * The sidebar column and the phone's bottom chrome: header, topic list slot,
 * version banner slot, identity band, transport alarm and the row of doors.
 */
export function AppSidebar({
  sidebarRef, sidebarContentRef, isMobile, tabStrip, sidebarCollapsed, onToggleSidebar, sidebarWidth, floatingSplits,
  topicsMenu, wsStatus, topicsError, onWSMessage, menuPreferences,
  setSearchScope, setShowSearch, setShowChangelogFromMenu,
  handleQuickCreateTopic,
  boardInFront, chatInFront, handleMobileBoardToggle, waitingCount, children,
}: AppSidebarProps) {
  const keyboardUp = useOnScreenKeyboard();
  const immersive = useImmersiveDetail();
  // The foot floats over the end of the list, and its height changes with what
  // it has to say (a banner, an alarm): the list reserves what it measures.
  const footRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const foot = footRef.current;
    const column = sidebarRef.current;
    if (isMobile || !foot || !column) return;
    const measure = () => column.style.setProperty('--sidebar-foot-h', `${foot.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(foot);
    return () => { observer.disconnect(); column.style.removeProperty('--sidebar-foot-h'); };
  }, [isMobile, sidebarRef]);
  return (
    <>
      {/* Sidebar */}
      <div
        ref={sidebarRef}
        role="navigation"
        aria-label="Topics sidebar"
        // The column declares itself so CSS can name it. What it names today is
        // the rule that stops a finger from turning a drag into a text
        // selection (`index.css`, `@media (pointer: coarse)`): the drawer
        // swipe, the pinned tiles and the topic rows are all born from a still
        // finger on a line of text, which is what iOS reads as "select this".
        data-sidebar=""
        // Nothing under the header or the foot until the list says so
        // (`ScrollThumb` takes them off): constants, so React never puts them back.
        data-at-top=""
        data-at-bottom=""
        onPointerOver={placeCircle}
        onFocus={placeCircle}
        // `group/sidebar`: some sidebar affordances light up only when you hover
        // over it (the "+" of the groups at the bottom). The hover group lives
        // HERE and not on the single bar because the hidden target would
        // otherwise be impossible to find: you enter the sidebar and the
        // control is there.
        // `bg-app-chrome`, not `bg-surface`: the sidebar is CHROME, and chrome
        // steps back under the page instead of standing above it. It was `bg-surface`
        // (#fff / #181a20), i.e. LIGHTER than the page, on iPhone it left a step
        // towards iOS's black status bar, and the band at the top
        // changed tint as the sidebar opened and closed. The token also carries
        // the transparency on the mac shell: see --chrome-bg in index.css.
        // A SHADOW SEPARATES TWO PLANES, A LINE SEPARATES TWO ZONES OF THE SAME PLANE.
        //
        // On desktop the sidebar is `fixed` above the content and it cast a
        // `shadow-2xl`: twenty-five pixels of gradient laid ON the content.
        // As long as the two surfaces had different tints that gradient read
        // as depth. Since the veil became one they have the same
        // pixel, measured: sidebar #191b1e, content #191b1e, and the shadow
        // is the only thing left in between: a dark band with no sharp edge, which reads
        // as a double spacing and as a third tint (#17191c at x=211,
        // going back up to #191b1e only at x=236). «They have no border, there is a double
        // spacing and the colours are not the same» (09/08): three
        // symptoms of a single thing.
        //
        // With FLOATING panes the shadow is right and stays: there the sidebar
        // really is on a different plane, detached from its gap. Without them, the two planes
        // are one, and what is needed is a boundary, one pixel, not twenty-five.
        // The phone drawer has its own rule (`.sidebar-drawer`, index.css): it
        // slides on transform alone at a constant width, and hides itself with
        // `visibility` once it is off screen, which is what `data-drawer` drives.
        data-drawer={isMobile ? (sidebarCollapsed ? 'closed' : 'open') : undefined}
        className={`group/sidebar bg-app-chrome flex flex-col flex-shrink-0 overflow-hidden ${
          isMobile ? 'sidebar-drawer fixed top-(--visible-top) bottom-(--visible-bottom) left-0 z-50 w-full'
            : `sidebar-transition fixed top-(--visible-top) bottom-(--visible-bottom) left-0 z-40 ${floatingSplits ? 'shadow-2xl' : 'border-r border-app-border'}`
        }`}
        style={{
          // Non-mobile: the sidebar is position:fixed with a CONSTANT width and collapses
          // via a composited translateX, so the content area never resizes on toggle, the
          // reveal is the FLIP push on #main-content (useSidebarFlipPush). Mobile is a
          // full-width drawer that slides the same way.
          //
          // On mobile the two measures come from `mobileDrawerStyle`, which is the
          // same function `useSidebarSwipe` uses to put the column back in place
          // after a drag: React and the gesture write the SAME element,
          // and two copies of the same strings would diverge at the first touch-up.
          width: isMobile ? mobileDrawerStyle(sidebarCollapsed).width : `${sidebarWidth}px`,
          transform: isMobile
            ? mobileDrawerStyle(sidebarCollapsed).transform
            : (sidebarCollapsed ? 'translateX(-100%)' : 'translateX(0)'),
          // Safe-area top inset applied UNCONDITIONALLY: env() self-zeroes when
          // there's no inset (desktop, non-notched), so gating it on isPWA was
          // the bug that left content clipped under the notch when the app is
          // opened in a plain mobile browser tab (e.g. over Tailscale, where
          // display-mode is 'browser', not 'standalone'). The mobile sidebar is
          // `position: fixed inset-y-0`, so it escapes the root and needs its own.
          //
          // ON A PHONE THE COLUMN IS NOT PUSHED DOWN, IT IS PADDED FROM INSIDE.
          // Asked from a phone (card 1e015ad6): the top row should have no
          // ground of its own, "so that scrolling the sidebar the tabs go under
          // it, and under the safe area too". A padding on THIS element cannot
          // do that: it moves the scroller down, so the list ends where the row
          // begins and nothing ever passes behind it. So down there the room
          // becomes `--sidebar-scroll-top`, which the scrolling column takes as
          // its own padding-top, and the rows travel behind the row and behind
          // the status bar as soon as the list moves, the way a native list does.
          //
          // AT REST THE FIRST ROW SITS UNDER THE TITLE, NOT BEHIND ITS VEIL. The
          // room is the safe area, the COMPACT row (44, exactly its commands:
          // the row is compact at rest, mobile-chrome-feedback A1) and one step
          // of the column, the same painted gap as between two cards and as
          // under the desktop header (HDRGAP-01). With the inset alone (A1 as
          // first built) «Automazioni» was born behind «Topics»: legible through
          // the veil on WebKit, a blurred smudge on Chromium (27/11). With the
          // whole row (56) it was 12px of dead band under the notch. The veil
          // is for rows that scroll under the title, not for the first one.
          //
          // On a desktop the header's buttons are a tab tall (34). With the
          // tabs at the side the row is 46 (CHROME_ROW_SIDE_PX), so their ink
          // already ends one step above the list. With the strip it is 40 and
          // their ink ends 3px above: the list adds the other half of the
          // column's step. Either way the painted gap under the header is one
          // step, as between two cards (HDRGAP-01). The header floats over
          // the list, so its own height is part of that room.
          paddingTop: isMobile ? 0 : 'var(--sat)',
          [SIDEBAR_SCROLL_TOP_PROPERTY as string]: isMobile
            ? `calc(var(--sat, 0px) + ${COLUMN_GAP}px)`
            : `${chromeRowPx(tabStrip) + COLUMN_GAP - (chromeRowPx(tabStrip) - TAB_BUTTON_PX) / 2}px`,
          // The column is `fixed inset-y-0`: it escapes the root's padding, so
          // it reserves the bottom band itself. And it reserves it INSIDE the
          // scroller, not as the column's padding: the button row has no
          // ground and the notice band («Claude usage») a translucent one,
          // so their height becomes a spacer OF THE SCROLLER, as at the top:
          // at rest the last tab sits above the band and the buttons, and
          // scrolling the tabs pass under them instead of being cut in half
          // on the edge.
          paddingBottom: 0,
          [SIDEBAR_SCROLL_BOTTOM_PROPERTY as string]: isMobile
            // While the drawer is away its room stays the one it had: a chat takes
            // the row off the screen, and a list left at its end would come back moved.
            ? `calc(${sidebarCollapsed ? MOBILE_BAR_HEIGHT : 'var(--mobile-chrome-h, 0px)'} + var(--mobile-transport-h, 0px))`
            : 'var(--sidebar-foot-h, 0px)',
          // The ground of the header and of the foot is drawn as a tab: the rows' side inset, and a tab's
          // height inside the header's row (`.sidebar-float` in index.css).
          ['--sidebar-float-inset' as string]: `${ROW_INSET}px`,
          ['--sidebar-head-inset' as string]: `${(chromeRowPx(tabStrip) - TAB_BUTTON_PX) / 2}px`,
        }}
      >

        <SidebarHeader
          isMobile={isMobile}
          tabStrip={tabStrip}
          topicsMenu={topicsMenu}
          onWSMessage={onWSMessage}
          onToggleSidebar={onToggleSidebar}
        />

        {/* SidebarControls removed: search is now the inline header input,
            view-mode + archived toggles live in the Topics ▾ menu, and ⌘K
            (the field, ⌘K) remains via setShowSearch / the keyboard shortcut. */}
        {/* topicsError ("Using cached data, server unreachable") moved to the
            bottom SidebarStatusBar, see <SidebarStatusBar dataNotice={…} />. */}

        <div ref={sidebarContentRef} className="sidebar-float-list flex-1 flex flex-col min-h-0" data-testid="sidebar-topic-list">
          {children}
        </div>

        {/* THE VERSION BANNER LANDS HERE, inside the column and at its full
            width, no longer as a floating card anchored to the little number
            at the foot. See DevBundleToast / UpdaterToast: they look for
            this slot and portal into it. */}
        {/* On the phone the column runs to the bottom of the screen, under the
            row of buttons (`MobileChromeBar`): the list pays that band as a
            spacer of its own (`SIDEBAR_SCROLL_BOTTOM_PROPERTY`), and so must
            this slot, or the banner sits BEHIND the row. Measured 04/10 at
            390x844: only its eyebrow and the X peeked out, and a tap on the
            centre of the reload button landed on the search button. */}
        <div ref={footRef} className={isMobile ? 'contents' : 'sidebar-float sidebar-float-bottom bottom-0'}>
        {!isMobile && <span aria-hidden className={SIDEBAR_FLOAT_GROUND} />}
        {!isMobile && (
          <div data-update-slot className="empty:hidden" style={{ paddingInline: ROW_INSET, paddingBottom: ROW_INSET }}>
            {!sidebarCollapsed && <SystemNoticeBar />}
          </div>
        )}

        {/* THE FOOT OF THE COLUMN KEEPS THE IDENTITY, and nothing else.

            The machine's state, connection, memory, version, restart, moved
            into the «Topics» menu on 31/08, where it was asked for and where the
            phone has had it since 07/08. The identity band did NOT follow, and
            that is the deliberate half: its contract is RESPONSIVE (the three
            subjects hold one line at sidebar widths 180, 256 and 400, measured
            in identity-chips.spec.ts) and the desktop dropdown is
            `min-w-50` and does not track the column, moving it in would
            not have relocated the band, it would have deleted the contract the
            band exists to satisfy. It also leaves the accounts where a person
            already looks, which is the half that sent this bar back down here
            on 07/08. See SIDEBAR-STATUS-01. */}
        {!isMobile && (
        <ErrorBoundary fallbackMessageKey="crash.identityBand">
          <SidebarStatusBar
            // THE COMMANDS OF THE COLUMN COME DOWN HERE. On the desktop the
            // user card is the only door of the chrome: archived, view,
            // history, settings and the state of the machine live in
            // its menu, not in a dropdown hanging off the title.
            commands={{
              preferences: menuPreferences,
              onOpenChangelog: (version) => setShowChangelogFromMenu(version),
            }}
          />
        </ErrorBoundary>
        )}
        </div>
      </div>

      {/* THE PHONE'S FIVE DOORS, search · pencil · task · waiting · profile.
          It stands OUTSIDE the column, not inside: the row must stay under the
          fingers even with the drawer shut, or the board switch would be a
          one-way street (board open, the button back to the list gone with the
          column). That is also why it paints itself instead of inheriting the
          sidebar's chrome. The pencil opens a chat straight away, and the
          field of a new tab when it is held (A6). */}
      {/* THE TRANSPORT ALARM ON THE PHONE. The «Offline» / «Reconnecting…» /
          «cached data» rows lived ONLY inside the `{!isMobile && …}` block of
          the bar at the foot of the column, i.e. they did not exist at all on
          the device that actually loses the network. Here they are outside the
          drawer, like the bottom row: visible without opening anything. The
          identity band stays desktop-only, which is the other half. */}
      <ErrorBoundary fallbackMessageKey="crash.transportBand">
        <NoticeSources wsStatus={wsStatus} dataNotice={topicsError} />
      </ErrorBoundary>
      {isMobile && (
        <ErrorBoundary fallbackMessageKey="crash.transportBand">
          <MobileTransportBand keyboardVisible={keyboardUp} drawerOpen={!sidebarCollapsed} />
        </ErrorBoundary>
      )}

      <MobileChromeBar
        onSearch={() => { setSearchScope('all'); setShowSearch(true); }}
        addSlot={
          <NewTabButton onNewChat={() => { void handleQuickCreateTopic(); }} onNewTab={openNewTab} triggerVariant="bar" />
        }
        boardInFront={boardInFront}
        onToggleBoard={handleMobileBoardToggle}
        // THE SAME boolean `boardInFront` is computed from: they used to
        // be two different predicates, and between 768 and 1023 on touch the
        // row lit up over a desktop layout with its switch stuck one-way.
        mobile={isMobile}
        hidden={(chatInFront || immersive) && sidebarCollapsed}
        // THE Profile PANE, no longer the Settings modal.
        //
        // It led to Settings → Profile, i.e. into a panel that opens
        // over the app and has to be closed to get back to work. Now it is a tab
        // like Dashboard and Board: `topics:open-utility` is the bus that opens
        // them all (the listener lives in `usePanelLifecycle` and accepts the set
        // `UTILITY_PANEL_TYPES`), and on the phone `handleOpenAsPage` closes the
        // drawer by itself. The section in Settings stays where it was.
        onOpenProfile={() => { window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'profile' } })); topicsMenu.setShowTopicsMenu(false); }}
        waitingCount={waitingCount}
        // A5: the door ALWAYS answers. With a queue it takes the ⌘J step, with
        // an empty queue it opens the Waiting page (the Inbox's Now) instead
        // of staying mute. One prop, so detaching it silences both branches.
        onNextWaiting={() => window.dispatchEvent(new CustomEvent(waitingCount === 0 ? OPEN_INBOX_EVENT : NEXT_WAITING_EVENT))}
      />
    </>
  );
}
