/**
 * «TO LOOK AT»: THE INBOX of the things that are lit (notifications-redesign,
 * design section 9, ATTN-09), and of what the hub asks of the person
 * (hub-smistamento, HUBBR-06). It replaces the history button.
 *
 * The button carries THE number: how many rows «Ora» lists, the same the
 * Dock, the tray and the tab say (the ledger, `BellLedger` in
 * `useTabNotifications`). Its colour says the first group: amber when
 * something waits for an answer («Decidi tu»), else blue for the finished,
 * else grey for warnings alone; nothing at zero.
 *
 * The panel itself (`InboxPanel.tsx`) is a chunk of its own, loaded the first
 * time the pointer or the keyboard comes near the button: the button is on
 * every screen, the panel only on the ones where it is opened.
 *
 * Keyboard: ⇧⌘I opens it (see the panel for the rest). Touch: a bottom sheet
 * under 768px (the `Menu` primitive).
 */
import { Suspense, lazy, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { LoadingState, RetryBoundary } from '../../ui/primitives/States';
import { useSlowLoad } from '../../lib/slowLoad';
import { Bell } from 'lucide-react';
import type { WSMessage } from '../../types';
import { Menu } from '../Shared/Menu';
import { NotificationBadge } from '../Shared/NotificationBadge';
import { useT } from '../../hooks/useT';
import { useTabNotifications } from '../../hooks/useTabNotifications';
import { bellSum } from '../../lib/bellGroups';
import { CLOSE_INBOX_EVENT, OPEN_INBOX_EVENT, type OpenInboxDetail } from '../../lib/inboxEvents';
import { TAB_BUTTON, TAB_BUTTON_SQUARE, tabButton } from '../../lib/selectionStyles';
import { retryingChunk } from '../../lib/chunkReloadGuard';
import { NO_DRAG_REGION } from '../../lib/shell/dragRegion';

// Destructured so knip sees which export is read (check:deadcode-blindspots).
// `retryingChunk`: a chunk that failed once is fetched again under a fresh URL,
// since the browser keeps a failed module import failed for the page's life.
const loadPanel = retryingChunk('InboxPanel', async () => {
  const { default: Panel } = await import('./InboxPanel');
  return { default: Panel };
});

const BADGE_VARIANT = { 'needs-you': 'needsYou', quiet: 'quiet' } as const;

/**
 * The bell's number and name, and the model behind them: one reading for every
 * bell that opens this panel (the column's and the phone's header on a pane),
 * so two bells never show different numbers for the same sheet.
 */
// eslint-disable-next-line react-refresh/only-export-components -- the badge and the bell read the same sheet, kept next to each other
export function useInboxBadge() {
  const tr = useT();
  const { bell } = useTabNotifications();
  const badge = { count: bell.total, tone: bell.tone };
  const label = bell.total === 0 ? tr('inbox.title') : tr('inbox.button.total', { n: bell.total });
  /** What the number counts, said under the pointer: the Board's tile counts something else, the cards that stand on you. */
  const about = bell.total === 0 ? undefined : bell.total === 1 ? tr('inbox.number.aboutOne') : tr('inbox.number.about', { n: bell.total });
  /** What the bell lists under «Other»: it asks nothing and is in no number, but for the notes that sound like another. */
  const other = bellSum(bell.layout.other);
  return { model: bell.model, badge, other, label, about, variant: BADGE_VARIANT[badge.tone] };
}

export function Inbox({
  onWSMessage,
  isMobile = false,
  className = '',
  trigger = true,
}: {
  onWSMessage: (handler: (msg: WSMessage) => void) => () => void;
  isMobile?: boolean;
  className?: string;
  /** False on the phone's home: the bell lives in the Profile pane there
   *  (`ProfileHomeTools`), and this stays mounted only to answer
   *  `OPEN_INBOX_EVENT` with its sheet, which needs no anchor. */
  trigger?: boolean;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { model } = useInboxBadge();
  // The tab an opener asked for (History for a hub's `#journal`): a new object per request, so two
  // equal requests in a row both land. Dropped on close, so a later click opens on «now» again.
  const [tabRequest, setTabRequest] = useState<{ tab: 'now' | 'history' } | null>(null);
  const close = () => { setOpen(false); setTabRequest(null); };
  // Publish the sheet's state for a bell mounted elsewhere (the phone's
  // Profile head), so its `aria-expanded` and fill tell the truth.
  useEffect(() => { setInboxOpen(open); }, [open]);
  useEffect(() => {
    const onClose = () => { setOpen(false); setTabRequest(null); };
    window.addEventListener(CLOSE_INBOX_EVENT, onClose);
    return () => window.removeEventListener(CLOSE_INBOX_EVENT, onClose);
  }, []);
  const slow = useSlowLoad();
  // A rejected `lazy()` stays rejected: a retry needs a fresh one.
  const [InboxPanel, setInboxPanel] = useState(() => lazy(loadPanel));

  // ⇧⌘I: the chord announces, the button answers.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const tab = (e as CustomEvent<OpenInboxDetail | undefined>).detail?.tab;
      if (tab) setTabRequest({ tab });
      void loadPanel();
      setOpen(true);
    };
    window.addEventListener(OPEN_INBOX_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_INBOX_EVENT, onOpen);
  }, []);

  return (
    <>
      {trigger && (
        <InboxBell
          triggerRef={triggerRef}
          open={open}
          onClick={() => (open ? close() : setOpen(true))}
          isMobile={isMobile}
          className={className}
        />
      )}
      <Menu
        open={open}
        anchorRef={triggerRef}
        onClose={close}
        role="dialog"
        ariaLabel={tr('inbox.title')}
        width="panel"
        unmanagedFocus
        testId="inbox-panel"
        className="flex flex-col overflow-hidden"
        // On the phone: the door sheet, as Search and New. The panel brings
        // its own `DoorSheetHeader` because its header holds the tabs.
        sheet="door"
      >
        {/* The panel is a chunk of its own. While it travels the sheet said
            nothing (an empty busy box, seconds on a slow phone line), and a
            chunk that never arrived left it blank for good: now it says it is
            loading, and a failure says so with a retry. */}
        <RetryBoundary title={tr('inbox.loadError')} retryLabel={tr('common.retry')} onRetry={() => setInboxPanel(() => lazy(loadPanel))}>
          <Suspense fallback={<LoadingState title={tr(slow ? 'common.slowLoad' : 'inbox.loading')} />}>
            <InboxPanel model={model} onWSMessage={onWSMessage} onClose={close} tabRequest={tabRequest} />
          </Suspense>
        </RetryBoundary>
      </Menu>
    </>
  );
}

/** The sheet's open state, for a bell mounted away from the sheet. */
let inboxOpen = false;
const openListeners = new Set<() => void>();
function setInboxOpen(next: boolean) {
  if (next === inboxOpen) return;
  inboxOpen = next;
  openListeners.forEach((l) => l());
}
// eslint-disable-next-line react-refresh/only-export-components -- the bell and the sheet share this state
export function useInboxOpen(): boolean {
  return useSyncExternalStore((l) => { openListeners.add(l); return () => openListeners.delete(l); }, () => inboxOpen);
}
/** Toggle the sheet from a bell that does not own it (`ProfileHomeTools`). */
// eslint-disable-next-line react-refresh/only-export-components -- same reason
export function toggleInbox(): void {
  window.dispatchEvent(new CustomEvent(inboxOpen ? CLOSE_INBOX_EVENT : OPEN_INBOX_EVENT));
}

/**
 * THE bell, one definition: the column's header mounts it next to its sheet,
 * the phone's Profile head mounts it alone (the sheet stays with the home).
 * Same name, badge, tone, waiting flag and preload in both places.
 */
/**
 * The number on a bell, wherever the bell is drawn. Never above its button: a
 * bell sits on the window's first row on every width, and 4px higher the chip
 * was cut by the window's edge. With the mouse it leans out to the side
 * instead, where the row is empty, so two figures do not cover the bell.
 */
export function InboxCount({ isMobile = false, testId }: { isMobile?: boolean; testId: string }) {
  const { badge, label, about, variant } = useInboxBadge();
  return <NotificationBadge count={badge.count} variant={variant} title={about} ariaLabel={label} className={isMobile ? 'absolute top-0.5 right-0' : 'absolute top-0 -right-2'} testId={testId} />;
}

export function InboxBell({ open, onClick, isMobile = false, className = '', triggerRef }: {
  open: boolean;
  onClick: () => void;
  isMobile?: boolean;
  className?: string;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}) {
  const tr = useT();
  const { badge, label } = useInboxBadge();
  const preload = () => { void loadPanel(); };
  return (
    <button
        ref={triggerRef}
        type="button"
        onClick={onClick}
        onPointerEnter={preload}
        onFocus={preload}
        // A tab button like its neighbours on the row (Search, «+» and the
        // column's toggle): a row's height, square, no ground at rest, the
        // open tabs' ground while its panel is open.
        className={`relative ${TAB_BUTTON} ${TAB_BUTTON_SQUARE} ${tabButton(open)} cursor-pointer app-no-drag ${className}`}
        // The attribute, not only the class: under Tauri it is what gives up
        // dragging the window (tests/e2e/drag-regions.spec.ts).
        {...NO_DRAG_REGION}
        style={{ pointerEvents: 'auto' }}
        title={tr('inbox.title')}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="inbox-button"
        data-waiting={badge.count > 0 ? 'true' : undefined}
        data-tone={badge.count > 0 ? badge.tone : undefined}
      >
        <Bell size={isMobile ? 18 : 14} aria-hidden="true" />
        <InboxCount isMobile={isMobile} testId="inbox-count" />
    </button>
  );
}
