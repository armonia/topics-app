/**
 * THE PANEL OF «TO LOOK AT» (ATTN-09, HUBBR-06, HUBBR-07): a chunk of its own,
 * loaded when the button is first approached (`Inbox.tsx`).
 *
 *   - «Now»: the groups of `bellGroups`, in their one order: «Decide» (the
 *     waits of Topics and the hub's items together, deadlines first), «Broken»,
 *     «Quotas and accounts», «To look at», «System», «Finished» (each with «Mark seen»,
 *     and «Mark all seen» on its heading). An empty group is not drawn; a
 *     group of the hub's warnings shows five rows and «N more». A row of chips
 *     on top jumps to a group, a band says when the hub stopped answering.
 *     Then a quiet line «3 at work» that opens in place.
 *   - «History»: the log, by day, read only, with the hub's diary merged in
 *     (failed runs, agents, workflows, what you said; never the routine runs
 *     that went well), the Claude proxy's account log, and a filter:
 *     everything, Topics, automations and agents, Claude accounts, problems
 *     (`BellHistory.tsx`).
 * OPENING THE PANEL MARKS NOTHING (choice 4). A row of Topics opens its subject
 * where it waits (the chat, the card's drawer, the terminal) and, for a
 * finished one, marks it seen with the epoch the row showed.
 *
 * Keyboard: ↑/↓ move, Enter opens, E marks seen, ⇧E marks all seen, ←/→
 * change tab, Esc closes and gives the focus back to the button. One tab stop
 * in, one out: the rows are a roving list. Touch: rows of 56px with 44px
 * targets, and a swipe to the left on a finished row marks it seen.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { AgentMeter } from '../Board/WorkMeter';
import { DoorSheetHeader } from '../Shared/DoorSheet';
import { atTopAttrs } from '../../lib/doorSheet';
import {
  Bot, CalendarClock, Check, Copy, ExternalLink, Link, ShieldCheck, ShieldX, ChevronDown, KeyRound, CircleAlert, Ellipsis, CircleCheck, CircleX, ClipboardCheck, CloudOff, Eye, Gauge, GitPullRequest, Hand,
  MessageCircleQuestion, MessageSquare, PauseCircle, Settings, ShieldAlert, SquareCheck, Stethoscope, TerminalSquare,
  type LucideIcon,
} from 'lucide-react';
import type { WSMessage } from '../../types';
import '../../lib/i18n-bell-words';
import { useT } from '../../hooks/useT';
import { useMobile } from '../../hooks/useMobile';
import { useNotificationHistory } from '../../hooks/useNotificationHistory';
import { retryHub, useBellActions, useBellDiary, useProxyEvents } from '../../hooks/useBellPanel';
import { useTabNotifications } from '../../hooks/useTabNotifications';
import { rereadBellExtras } from '../../state/bellExtras';
import { chatApi } from '../../lib/api';
import { sendAttentionSeenItems } from '../../state/attention';
import { markAllSeenItems, quietItemsOf, type InboxItem, type InboxKind, type InboxModel, type InboxQuietItem } from '../../lib/inboxModel';
import { useActiveAgentRows } from '../../state/signals';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { useOutsideAgents } from '../../state/atWork';
import { useAttentionRows } from '../../state/attention';
import { useTopics, useTerminalSessions } from '../../contexts/TopicsContext';
import { bellSum, type BellEntry, type BellGroup, type BellGroupKey } from '../../lib/bellGroups';
import type { HubLiveTopic } from '../../state/hubLive';
import type { HistoryFilter } from '../../lib/bellHistory';
import { openDeepLinkInApp } from '../../lib/deepLinkEntry';
import { openUserMenu } from '../../lib/openUserMenu';
import { WARNING_TEXT, DANGER_TEXT } from '../../lib/popoverStyles';
import { STATUS_CHIP, STATUS_DOT } from '../../lib/statusVisual';
import { useSharedNow } from '../../state/useSharedNow';
import { BellTime, HubRow, RowShell, useBellButton } from './BellRows';
import { History } from './BellHistory';
import { MailWaitsList } from '../MailWaits/MailWaitsList';
import { EmptyState } from '../../ui/primitives/EmptyState';
import { Button } from '../../ui/primitives/Button';
import { useCopyWithToast, useObjectMenu } from '../Shared/ObjectMenu';
import { WithObjectMenu } from '../Shared/WithObjectMenu';

const REASON_ICON: Record<string, LucideIcon> = {
  question: MessageCircleQuestion,
  permission: ShieldAlert,
  plan: ClipboardCheck,
  review: GitPullRequest,
  parked: PauseCircle,
};

// Typed on InboxKind, not string: a kind missing here rendered an undefined
// element type, and a scheduled job waiting in the bell crashed the whole app
// on open (React #130), on the phone and on the desktop alike.
const KIND_ICON: Record<InboxKind, LucideIcon> = { chat: MessageSquare, terminal: TerminalSquare, card: SquareCheck, job: CalendarClock };

type Tab = 'now' | 'history';

/** How each group is headed: its icon, its colour, its words. */
const GROUP_HEAD: Record<BellGroupKey, { icon: LucideIcon; label: string }> = {
  blocked: { icon: Hand, label: 'bell.group.blocked' },
  account: { icon: KeyRound, label: 'bell.group.account' },
  ask: { icon: Hand, label: 'bell.group.ask' },
  irreversible: { icon: ShieldAlert, label: 'bell.group.irreversible' },
  chat: { icon: MessageCircleQuestion, label: 'bell.group.chat' },
  visual: { icon: Eye, label: 'bell.group.visual' },
  recent: { icon: CalendarClock, label: 'bell.group.recent' },
  decisions: { icon: Bot, label: 'bell.group.decisions' },
  stale: { icon: CalendarClock, label: 'bell.group.stale' },
  cards: { icon: SquareCheck, label: 'bell.group.cards' },
  broken: { icon: CircleX, label: 'bell.group.broken' },
  automations: { icon: CalendarClock, label: 'bell.group.automations' },
  look: { icon: CircleAlert, label: 'bell.group.warnings' },
  quota: { icon: Gauge, label: 'bell.chip.quota' },
  system: { icon: Stethoscope, label: 'system.row' },
};

function openSubject(item: Pick<InboxItem, 'kind' | 'id' | 'title' | 'url'>): void {
  if (item.url) { openDeepLinkInApp(item.url); return; }
  if (item.kind === 'terminal') {
    window.dispatchEvent(new CustomEvent('topics:open-terminal-pane', { detail: { sessionId: item.id, name: item.title } }));
  }
}

export default function InboxPanel({ model, onWSMessage, onClose, tabRequest = null }: {
  model: InboxModel;
  onWSMessage: (handler: (msg: WSMessage) => void) => () => void;
  onClose: () => void;
  /** The tab an open asked for (a hub's `#journal` asks for History); a new object per request. */
  tabRequest?: { tab: Tab } | null;
}) {
  const tr = useT();
  const { isTouch, isMobile } = useMobile();
  const [tab, setTab] = useState<Tab>(tabRequest?.tab ?? 'now');
  useEffect(() => { if (tabRequest) setTab(tabRequest.tab); }, [tabRequest]);
  const listRef = useRef<HTMLDivElement>(null);
  const history = useNotificationHistory(onWSMessage);
  const reloadHistory = history.reload;
  useEffect(() => { if (tab === 'history') reloadHistory(); }, [tab, reloadHistory]);
  // THE LEDGER the button counts: the same groups, so «Ora» says the button's number.
  const { bell } = useTabNotifications();
  const { layout, total: nowCount } = bell;
  const partial = bell.hub.present && !bell.hub.answering;
  const { present, answering, downSince, unread, jarvis } = bell.hub;
  // WHO IS AT WORK, the foot: the same rows and the same number as the identity
  // pill and System's «Agenti e lavori» (`state/atWork`), outside Topics included.
  const agentRows = useActiveAgentRows(useTerminalSessions(), useTopics());
  const attention = useAttentionRows();
  const working = useMemo(() => quietItemsOf(agentRows.working, attention), [agentRows, attention]);
  const outside = useOutsideAgents();
  // Opening reads the hub's lists again (the automations included): what the panel shows is fresh.
  useEffect(() => { if (answering) void rereadBellExtras(); }, [answering]);
  const diary = useBellDiary(tab === 'history');
  const proxy = useProxyEvents(present && tab === 'history');
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('all');
  const showAccounts = useCallback(() => { setHistoryFilter('accounts'); setTab('history'); }, []);

  // The focus goes to the first row on open, so ↓/Enter work at once. NOT IN ONE CALL. The `Menu` places its panel in a layout effect and shows
  // it on the commit after (`visibility: hidden` until measured), and this
  // effect runs before that commit: a hidden element refuses `focus()` in
  // silence, so the focus stayed on the bell and ↓/Enter did nothing (seen by
  // tests/e2e/attention-inbox.spec.ts). It tries again on the next frames
  // until the focus takes.
  // Not with a finger: the sheet opens under it, and a row painted as focused
  // there reads as pressed.
  useEffect(() => {
    if (isTouch) return;
    let frame = 0;
    let tries = 0;
    const attempt = () => {
      const target = listRef.current?.querySelector<HTMLElement>('[data-inbox-row]') ?? listRef.current;
      target?.focus({ preventScroll: true });
      if (target && document.activeElement !== target && tries++ < 10) frame = requestAnimationFrame(attempt);
    };
    attempt();
    return () => cancelAnimationFrame(frame);
  }, [tab, isTouch]);

  const openItem = useCallback((item: InboxItem) => {
    if (item.tier !== 'needs-you') sendAttentionSeenItems([item.seen]);
    openSubject(item);
    onClose();
  }, [onClose]);
  const markSeen = useCallback((item: InboxItem) => sendAttentionSeenItems([item.seen]), []);
  const markAll = useCallback(() => sendAttentionSeenItems(markAllSeenItems(model)), [model]);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-inbox-row]') ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!rows.length) return;
      const next = e.key === 'ArrowDown' ? Math.min(rows.length - 1, at + 1) : Math.max(0, at - 1);
      rows[at === -1 ? 0 : next].focus();
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      setTab((t) => (t === 'now' ? 'history' : 'now'));
      return;
    }
    if ((e.key === 'e' || e.key === 'E') && !e.metaKey && !e.ctrlKey && !e.altKey && tab === 'history') {
      e.preventDefault();
      // The focus stays in the panel: on the row that takes the place of the marked one, or on the list.
      const refocus = (from: number) => requestAnimationFrame(() => {
        const after = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-inbox-row]') ?? [])];
        (after[Math.min(from, after.length - 1)] ?? listRef.current)?.focus();
      });
      if (e.shiftKey) {
        markAll();
        // Now, not when the rows leave: a focused row that unmounts takes the keys with it.
        listRef.current?.focus();
        return;
      }
      const subject = rows[at]?.dataset.subject;
      const item = model.finished.find((f) => f.subject === subject);
      if (!item) return;
      markSeen(item);
      refocus(at);
    }
  };

  // Tabs and settings: in the phone's door sheet header, or in the desktop card's head.
  const row = (entry: BellEntry, first: boolean) => (entry.source === 'topics'
    ? <DecideRow key={entry.key} item={entry.item} first={first} onOpen={openItem} />
    : <HubRow key={entry.key} entry={entry} first={first} onNavigate={onClose} onShowAccounts={showAccounts} jarvis={jarvis} />);

  const headerActions = (
    <>
        <div role="tablist" aria-label={tr('inbox.title')} className={`ml-auto flex items-center gap-0.5 rounded-md bg-app-fill-subtle ${isTouch ? '' : 'p-0.5'}`}>
          {(['now', 'history'] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              tabIndex={tab === t ? 0 : -1}
              onClick={() => setTab(t)}
              data-testid={`inbox-tab-${t}`}
              className={`flex items-center gap-1.5 px-2.5 ${isTouch ? 'h-11 min-w-11' : 'h-6'} rounded text-mini font-medium transition-colors ${
                tab === t ? 'bg-app-bg text-app-text shadow-sm' : 'text-app-text-secondary hover:text-app-text'
              }`}
            >
              {tr(t === 'now' ? 'inbox.tab.now' : 'inbox.tab.history')}
              {t === 'now' && (nowCount > 0 || partial) && <span className="text-app-text-muted tabular-nums" data-testid="inbox-now-count">{nowCount}{partial ? '+' : ''}</span>}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => { onClose(); openUserMenu('notifications'); }}
          className={`${isTouch ? 'w-11 h-11' : 'w-6 h-6'} flex items-center justify-center rounded hover:bg-app-hover text-app-text-tertiary hover:text-app-text transition-colors cursor-pointer`}
          title={tr('notifications.settings')}
          aria-label={tr('notifications.settings')}
          data-testid="notification-settings-button"
        >
          <Settings size={13} aria-hidden="true" />
        </button>
    </>
  );

  return (
    <div className={`flex flex-col min-h-0 ${isMobile ? 'flex-1' : ''}`} style={isMobile ? undefined : { maxHeight: 'min(880px, calc(100dvh - max(52px, var(--sat) + 16px)))' }} onKeyDown={onKeyDown}>
      {isMobile ? (
        // The phone: the header every door sheet wears (`DoorSheet`), tabs and settings as its actions.
        <DoorSheetHeader title={tr('inbox.title')} onClose={onClose} closeLabel={tr('common.close')} actions={(
          <>
            {headerActions}
          </>
        )} />
      ) : (
      <>
      <div className="flex items-center gap-2 px-3 pt-2.5 pb-2 flex-shrink-0">
        <span className={`${isTouch ? 'text-body-lg' : 'text-compact'} font-semibold text-app-text`}>{tr('inbox.title')}</span>
        {headerActions}
      </div>
      <div className="h-px bg-app-border flex-shrink-0" />
      </>
      )}
      {tab === 'now' && present && !answering && <HubDownBand />}
      {tab === 'now' && unread.length > 0 && <HubUnreadBand topics={unread} />}

      <div ref={listRef} tabIndex={-1} role="tabpanel" {...(isMobile ? atTopAttrs : {})} className={`overflow-y-auto overscroll-contain min-h-0 outline-none ${isMobile ? 'edge-fade flex-1' : ''}`} data-testid={`inbox-panel-${tab}`}>
        {tab === 'now' ? (
          <>
            {layout.total === 0 && (isTouch ? (
              // On a phone the sheet's empty place is the design system's one, as on every other phone view.
              <div data-testid="inbox-empty">
                <EmptyState
                  icon={CircleCheck}
                  title={tr(unread.length > 0 ? 'bell.emptyUnread' : answering ? 'bell.empty' : 'inbox.empty')}
                  action={<span data-testid="inbox-empty-history"><Button variant="secondary" className="coarse:h-11" onClick={() => setTab('history')}>{tr('inbox.tab.history')}</Button></span>}
                  className="py-8"
                />
              </div>
            ) : (
              // The mockup's line: nothing waits, and (with the hub answering) nothing is broken; the log one click away.
              <div className="flex items-center gap-2 p-3 text-compact text-app-text-secondary" data-testid="inbox-empty">
                <CircleCheck size={14} className="flex-shrink-0 text-app-text-tertiary" aria-hidden="true" />
                <span className="min-w-0 flex-1">{tr(unread.length > 0 ? 'bell.emptyUnread' : answering ? 'bell.empty' : 'inbox.empty')}</span>
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={() => setTab('history')}
                  className="flex-shrink-0 font-medium text-primary hover:underline"
                  data-testid="inbox-empty-history"
                >
                  {tr('inbox.tab.history')}
                </button>
              </div>
            ))}
            {layout.top.length > 0 && (
              <section data-testid="inbox-waiting" data-count={layout.top.length}>
                <SectionHead label={tr('bell.top')} count={layout.top.length} />
                <ul>{layout.top.map((entry, i) => row(entry, i === 0))}</ul>
              </section>
            )}
            {layout.groups.length > 0 && (
              <section data-testid="bell-then" data-count={bellSum(layout.groups)}>
                <SectionHead label={tr('bell.then')} count={bellSum(layout.groups)} />
                {layout.groups.map((g) => <Fold key={g.key} group={g}>{() => <ul>{g.entries.map((e) => row(e, false))}</ul>}</Fold>)}
              </section>
            )}
            {layout.other.length > 0 && (
              <OtherSection count={`${bellSum(layout.other)}${partial ? '+' : ''}`}>
                {layout.other.map((g) => (
                  <Fold key={g.key} group={g}>
                    {() => (g.key === 'stale' ? <StaleList entries={g.entries} /> : <ul>{g.entries.map((e) => row(e, false))}</ul>)}
                  </Fold>
                ))}
              </OtherSection>
            )}
            <MailWaitsList />
          </>
        ) : (
          <>
          {layout.finished.length > 0 && (
            <section data-testid="inbox-finished" data-count={layout.finished.length}>
              <SectionHead label={tr('bell.history.finished')} count={layout.finished.length}>
                <button
                  type="button"
                  onClick={markAll}
                  className={`ml-auto flex items-center gap-1 ${isTouch ? 'h-11 px-2 text-prose' : 'h-5 pr-0.5 text-compact'} normal-case tracking-normal font-medium text-app-text-secondary hover:text-app-text transition-colors`}
                  data-testid="inbox-mark-all"
                  title={tr('inbox.markAll.hint')}
                >
                  {tr('inbox.markAll')}
                </button>
              </SectionHead>
              <ul>{layout.finished.map((item, i) => <FinishedRow key={item.subject} item={item} first={i === 0} onOpen={openItem} onMarkSeen={markSeen} />)}</ul>
            </section>
          )}
          <History
            rows={history.rows}
            diary={diary.rows}
            proxy={proxy}
            diaryReadAt={diary.readAt}
            hubPresent={present}
            loading={history.loading}
            hasMore={history.hasMore}
            loadingMore={history.loadingMore}
            loadMore={history.loadMore}
            onClose={onClose}
            filter={historyFilter}
            setFilter={setHistoryFilter}
          />
          </>
        )}
      </div>
      <QuietLine working={working} outside={outside} hubDown={present && !answering} downSince={downSince} onClose={onClose} />
    </div>
  );
}

/** The row of chips on top of «Now»: one per group, with its count, a click scrolls to it. */
function SectionHead({ label, count, children }: { label: string; count: number; children?: ReactNode }) {
  const { isTouch } = useMobile();
  return (
    <h3 className={`flex items-center gap-1.5 ${isTouch ? 'h-8.5 px-3.5 pt-1 text-compact' : 'h-6.5 px-3 pt-0.5 text-mini'} font-semibold uppercase tracking-[.04em] text-app-text-muted`}>
      {label}
      <span className="tabular-nums font-medium tracking-normal">{count}</span>
      {children}
    </h3>
  );
}

const FOLD_ROW = 'w-full flex items-center gap-2.5 text-left text-app-text hover:bg-app-hover focus-visible:bg-app-hover outline-none transition-colors';

/** A group closed to one line: its number is what it opens. */
function Fold({ group, children }: { group: BellGroup; children: () => ReactNode }) {
  const tr = useT();
  const { isTouch } = useMobile();
  const [open, setOpen] = useState(false);
  const { icon: Icon, label } = GROUP_HEAD[group.key];
  return (
    <div data-testid={`bell-group-${group.key}`} data-bell-group={group.key} data-count={group.entries.length}>
      <button type="button" data-inbox-row="" tabIndex={-1} aria-expanded={open} onClick={() => setOpen((v) => !v)} className={`${FOLD_ROW} ${isTouch ? 'min-h-11 px-3.5 text-prose' : 'min-h-8.5 px-3 text-compact'}`} data-testid="bell-fold">
        <Icon size={15} className="flex-shrink-0 text-app-text-tertiary" aria-hidden="true" />
        <span className="min-w-0 flex-1">{tr(label)}</span>
        <span className="tabular-nums text-app-text-muted">{group.entries.length}</span>
        <ChevronDown size={13} className={`flex-shrink-0 text-app-text-muted transition-transform ${open ? '' : '-rotate-90'}`} aria-hidden="true" />
      </button>
      {open && children()}
    </div>
  );
}

/** Everything that asks nothing now, on one closed line at the foot. */
function OtherSection({ count, children }: { count: string; children: ReactNode }) {
  const tr = useT();
  const { isTouch } = useMobile();
  const [open, setOpen] = useState(false);
  return (
    <section className="mt-1 border-t border-app-border/60" data-testid="bell-other">
      <button type="button" data-inbox-row="" tabIndex={-1} aria-expanded={open} onClick={() => setOpen((v) => !v)} className={`${FOLD_ROW} ${isTouch ? 'min-h-11 px-3.5 text-prose' : 'min-h-8.5 px-3 text-compact'}`} data-testid="bell-other-toggle">
        <Ellipsis size={15} className="flex-shrink-0 text-app-text-tertiary" aria-hidden="true" />
        <span className="min-w-0 flex-1">{tr('bell.other')}</span>
        <span className="tabular-nums text-app-text-muted">{count}</span>
        <ChevronDown size={13} className={`flex-shrink-0 text-app-text-muted transition-transform ${open ? '' : '-rotate-90'}`} aria-hidden="true" />
      </button>
      {open && <div className="pl-3">{children}</div>}
    </section>
  );
}

/** «Still valid?»: the person ticks, and only their press closes, by the same call «Done» makes. */
function StaleList({ entries }: { entries: BellEntry[] }) {
  const tr = useT();
  const { isTouch } = useMobile();
  const button = useBellButton();
  const { closeWaiting } = useBellActions();
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const items = entries.flatMap((e) => (e.source === 'waiting' ? [e.item] : []));
  const chosen = items.filter((i) => ticked.has(i.id));
  const toggle = (id: string) => setTicked((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const close = async () => {
    setBusy(true);
    setFailure(null);
    for (const item of chosen) {
      const reason = await closeWaiting(item.id);
      if (reason !== null) { setFailure(reason); break; }
    }
    setBusy(false);
  };
  return (
    <div data-testid="bell-stale">
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            <label className={`flex items-center gap-2.5 cursor-pointer hover:bg-app-hover ${isTouch ? 'min-h-11 px-3.5 text-prose' : 'min-h-8 px-3 text-compact'}`} title={item.why ?? item.title} data-testid="bell-stale-row">
              <input type="checkbox" checked={ticked.has(item.id)} onChange={() => toggle(item.id)} aria-label={tr('bell.stale.tick', { title: item.title })} />
              <span className="min-w-0 flex-1 truncate text-app-text">{item.title}</span>
              {item.since !== null && <BellTime at={item.since} className="text-app-text-muted" />}
            </label>
          </li>
        ))}
      </ul>
      {(chosen.length > 0 || failure) && (
        <div className="sticky bottom-0 flex items-center justify-end gap-2 px-3 py-1.5 bg-app-surface">
          {failure && <span className={`min-w-0 flex-1 truncate text-compact ${DANGER_TEXT}`} role="alert">{failure}</span>}
          <button type="button" disabled={busy || chosen.length === 0} onClick={() => void close()} className={button.primary} data-testid="bell-stale-close">
            {chosen.length === 1 ? tr('bell.stale.closeOne') : tr('bell.stale.close', { n: chosen.length })}
          </button>
        </div>
      )}
    </div>
  );
}

const SWIPE_COMMIT_PX = 72;

/** The words of a row of Topics that waits: what it asks on top, where it is under it. */
function decideText(item: InboxItem, tr: ReturnType<typeof useT>): { title: string; detail: string | null } {
  switch (item.reason) {
    case 'question':
      return item.detail ? { title: item.detail, detail: item.title } : { title: item.title, detail: null };
    case 'permission':
      return item.detail ? { title: tr('bell.topics.permission', { tool: item.detail }), detail: item.title } : { title: item.title, detail: null };
    case 'review':
      return { title: tr('bell.topics.review', { title: item.title }), detail: item.detail };
    case 'plan':
      return { title: tr('bell.topics.plan', { title: item.title }), detail: item.detail };
    default:
      return { title: item.title, detail: item.detail };
  }
}

/** The button of a row of Topics that waits: the verb of what it asks; every one opens it where it waits. */
const DECIDE_ACTION: Partial<Record<string, string>> = {
  question: 'bell.action.answer',
  plan: 'bell.action.openPlan',
  review: 'bell.action.openCard',
};

/**
 * A row of «Decidi tu» from Topics: the same row as the hub's, with the verb
 * of the answer. A chat's permission is answered in place («Allow», «Deny»),
 * as its panel in the chat does; a refusal of the server is said on the row.
 */
function DecideRow({ item, first, onOpen }: { item: InboxItem; first: boolean; onOpen: (i: InboxItem) => void }) {
  const tr = useT();
  const button = useBellButton();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { title, detail } = decideText(item, tr);
  const extra = [detail, item.unread > 1 ? tr('inbox.messages', { n: item.unread }) : null].filter(Boolean).join(' · ');
  const permission = item.permission;
  const decide = async (decision: 'allow' | 'deny') => {
    if (!permission) return;
    setBusy(true);
    setFailure(null);
    try {
      await chatApi.permissionResponse(permission.sessionKey, permission.toolCallId, decision);
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <RowShell
      attrs={{ 'data-testid': 'inbox-row', 'data-subject': item.subject, 'data-tier': item.tier }}
      icon={REASON_ICON[item.reason ?? ''] ?? KIND_ICON[item.kind]}
      tint={WARNING_TEXT}
      first={first}
      onOpen={() => onOpen(item)}
      title={title}
      at={item.since}
      verbs={[
        !!permission && { id: 'allow', label: tr('bell.action.allow'), icon: ShieldCheck, disabled: busy, run: () => decide('allow') },
        !!permission && { id: 'deny', label: tr('bell.action.deny'), icon: ShieldX, disabled: busy, run: () => decide('deny') },
      ]}
      second={failure ? <span className={`truncate ${DANGER_TEXT}`} data-testid="bell-row-error">{failure}</span> : (
        <>
          {item.project && <span className="flex-shrink-0 font-medium text-app-text-body">{item.project}</span>}
          {item.project && extra && <span className="flex-shrink-0">·</span>}
          <span className="truncate">{extra || (item.project ? '' : tr(`inbox.reason.${item.reason ?? item.tier}`))}</span>
        </>
      )}
      actions={permission ? (
        <>
          <button type="button" tabIndex={-1} disabled={busy} onClick={() => void decide('allow')} className={button.primary} data-testid="bell-allow">
            {tr('bell.action.allow')}
          </button>
          <button type="button" tabIndex={-1} disabled={busy} onClick={() => void decide('deny')} className={button.secondary} data-testid="bell-deny">
            {tr('bell.action.deny')}
          </button>
        </>
      ) : (
        <button type="button" tabIndex={-1} onClick={() => onOpen(item)} className={button.primary} data-testid="bell-answer">
          {tr(DECIDE_ACTION[item.reason ?? ''] ?? 'bell.open')}
        </button>
      )}
    />
  );
}

/**
 * A row of «Finite»: one line (title, where and what, the time on the right)
 * and the blue dot of the unseen, which becomes «Mark seen» under the pointer.
 * With a finger a swipe to the left marks it seen too.
 */
function FinishedRow({ item, first, onOpen, onMarkSeen }: { item: InboxItem; first: boolean; onOpen: (i: InboxItem) => void; onMarkSeen: (i: InboxItem) => void }) {
  const tr = useT();
  const { isMobile, isTouch } = useMobile();
  const [dx, setDx] = useState(0);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const Icon = item.tier === 'error' ? CircleAlert : item.kind === 'card' ? SquareCheck : item.kind === 'terminal' ? TerminalSquare : CircleCheck;
  const tint = item.tier === 'error' ? DANGER_TEXT : 'text-app-text-tertiary';
  const second = [
    item.project,
    item.detail,
    item.unread > 1 ? tr('inbox.messages', { n: item.unread }) : null,
  ].filter(Boolean).join(' · ') || tr(`inbox.reason.${item.reason ?? item.tier}`);

  const swipe = {
    onPointerDown: (e: ReactPointerEvent) => { if (e.pointerType !== 'mouse') start.current = { x: e.clientX, y: e.clientY, id: e.pointerId }; },
    onPointerMove: (e: ReactPointerEvent) => {
      const s = start.current;
      if (!s || s.id !== e.pointerId) return;
      const x = e.clientX - s.x;
      if (Math.abs(e.clientY - s.y) > Math.abs(x)) { start.current = null; setDx(0); return; }
      setDx(Math.min(0, x));
    },
    onPointerUp: () => {
      if (start.current && dx <= -SWIPE_COMMIT_PX) onMarkSeen(item);
      start.current = null;
      setDx(0);
    },
    onPointerCancel: () => { start.current = null; setDx(0); },
  };
  const copy = useCopyWithToast();
  const rowMenu = useObjectMenu({
    label: item.title,
    testId: 'inbox-row-menu',
    items: [
      { id: 'open', label: tr('objectMenu.open'), icon: ExternalLink, run: () => onOpen(item) },
      { id: 'mark-read', label: tr('objectMenu.markRead'), icon: Check, run: () => onMarkSeen(item) },
      !!item.url && { id: 'copy-link', label: tr('objectMenu.copyLink'), icon: Link, run: () => copy(new URL(item.url!, window.location.origin).href), separated: true },
      { id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(item.title), separated: !item.url },
    ],
  });

  // The menu's touch handlers sit on the <li>, the swipe's pointer handlers on the inner row: both live.
  return (
    <li className="group/inbox relative" data-testid="inbox-row" data-subject={item.subject} data-tier={item.tier} {...rowMenu.target}>
      {rowMenu.menu}
      {dx < 0 && (
        <div className="absolute inset-y-0 right-0 flex items-center pr-4 text-white bg-primary" style={{ width: Math.min(-dx, 160) }} aria-hidden="true">
          <Check size={14} className="ml-auto" />
        </div>
      )}
      <div className="relative flex items-center touch-pan-y hover:bg-app-hover focus-within:bg-app-hover transition-colors" style={dx ? { transform: `translateX(${dx}px)` } : undefined} {...swipe}>
        <button
          type="button"
          data-inbox-row=""
          data-subject={item.subject}
          tabIndex={first ? 0 : -1}
          onClick={() => { if (dx === 0) onOpen(item); }}
          className={`flex-1 min-w-0 flex items-center gap-2.5 text-left outline-none ${isMobile ? 'min-h-11 pl-3.5 pr-1' : 'min-h-7.5 pl-3 pr-1'}`}
        >
          <Icon size={isMobile ? 16 : 15} className={`flex-shrink-0 ${tint}`} aria-hidden="true" />
          <span className={`min-w-0 flex-1 ${isMobile ? 'block' : 'flex items-baseline gap-1.5'}`}>
            <span className={`font-medium text-app-text truncate ${isMobile ? 'block text-body-lg leading-[19px]' : 'flex-shrink-0 max-w-[60%] text-compact'}`}>{item.title}</span>
            <span className={`text-app-text-secondary truncate ${isMobile ? 'block text-prose' : 'flex-[1_1_auto] text-compact'}`}>{second}</span>
          </span>
          <BellTime at={item.since} className={`ml-auto text-app-text-muted ${isMobile ? 'text-prose' : 'text-compact'}`} />
        </button>
        <button
          type="button"
          tabIndex={-1}
          onClick={() => onMarkSeen(item)}
          className={`flex-shrink-0 ${isTouch ? 'w-11 h-11 mr-1' : 'w-6 h-6 mr-1.5'} flex items-center justify-center rounded text-app-text-tertiary hover:text-app-text hover:bg-app-hover opacity-100`}
          title={tr('inbox.markSeen')}
          aria-label={tr('inbox.markSeenOf', { name: item.title })}
          data-testid="inbox-mark-seen"
        >
          <span className={`w-1.5 h-1.5 rounded-full bg-primary ${isTouch ? '' : 'group-hover/inbox:hidden group-focus-within/inbox:hidden'}`} aria-hidden="true" />
          {!isTouch && <Check size={14} className="hidden group-hover/inbox:block group-focus-within/inbox:block" aria-hidden="true" />}
        </button>
      </div>
    </li>
  );
}

/** The task kinds the catalogue names; an unknown kind shows its label alone. */
const KNOWN_TASK_KINDS = new Set(['bash', 'agent', 'workflow', 'monitor', 'cron', 'command', 'wake', 'subagent']);

/**
 * THE FOOT OF THE PANEL: «14 at work», grey, no number on the button, opens
 * in place. The number is the identity pill's and System's (`state/atWork`):
 * the sessions of Topics at work, listed, and the hub's agents outside Topics
 * as one last row that opens «Agenti e lavori», where they are listed. A chat
 * waiting on the job it launched is at work like one that answers. On the
 * right, only when the hub stopped answering, since when: a hub that answers
 * is not news. Without anybody at work and with the hub fine there is no foot.
 */
function QuietLine({ working, outside, hubDown, downSince, onClose }: {
  working: InboxQuietItem[];
  outside: number;
  hubDown: boolean;
  downSince: number | null;
  onClose: () => void;
}) {
  const tr = useT();
  const now = useSharedNow();
  const { isTouch } = useMobile();
  const [open, setOpen] = useState(false);
  const copy = useCopyWithToast();
  const openOutside = () => { onClose(); openUserMenu('agents'); };
  const outsideMenu = useObjectMenu({
    label: tr('inbox.quiet.outside', { n: outside }),
    testId: 'inbox-quiet-outside-menu',
    items: [{ id: 'open', label: tr('inbox.quiet.outsideOpen'), icon: ExternalLink, run: openOutside }],
  });
  const total = working.length + outside;
  if (total === 0 && !hubDown) return null;
  const busy = total > 0;
  return (
    // The number as an attribute too: what the line says is copy, and a test
    // that reads copy freezes it (tests/e2e/CONVENTIONS.md).
    <div className="border-t border-app-border flex-shrink-0" data-testid={busy ? 'inbox-quiet' : 'bell-footer'} data-working={total} data-hub={hubDown ? 'down' : undefined}>
      {open && busy && (
        <ul className="py-1 border-b border-app-border/60 max-h-48 overflow-y-auto">
          {working.map((q) => {
            return (
              <WithObjectMenu
                key={q.subject}
                label={q.title}
                testId="inbox-quiet-row-menu"
                items={[
                  { id: 'open', label: tr('objectMenu.open'), icon: ExternalLink, run: () => openSubject(q) },
                  { id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(q.title), separated: true },
                ]}
              >
              {(menuTarget) => (
              <li {...menuTarget}>
                <button
                  type="button"
                  data-inbox-row=""
                  tabIndex={-1}
                  onClick={() => openSubject(q)}
                  className={`w-full flex items-center gap-2 pl-5 pr-3 ${isTouch ? 'min-h-11' : 'min-h-8'} text-left hover:bg-app-hover focus-visible:bg-app-hover outline-none transition-colors`}
                  data-testid="inbox-quiet-row"
                  data-loader-state={q.pending ? 'pending' : 'working'}
                >
                  {/* What it is doing, not what it is: the kind is in its title and its menu. */}
                  <span className="flex-shrink-0 inline-flex">
                    {q.pending ? <SparkLoader size={12} state="pending" /> : <SparkLoader size={12} activity="tool" />}
                  </span>
                  <span className="text-compact text-app-text truncate">{q.title}</span>
                  <AgentMeter id={q.id} className="ml-2" />
                  <span className="text-compact text-app-text-muted truncate ml-auto flex-shrink min-w-0">
                    {q.firstTask
                      ? KNOWN_TASK_KINDS.has(q.firstTask.kind) ? `${tr(`inbox.task.${q.firstTask.kind}`)}: ${q.firstTask.label}` : q.firstTask.label
                      : tr('inbox.quiet.atWork')}
                  </span>
                </button>
              </li>
              )}
              </WithObjectMenu>
            );
          })}
          {outside > 0 && (
            <li {...outsideMenu.target}>
              {outsideMenu.menu}
              <button
                type="button"
                data-inbox-row=""
                tabIndex={-1}
                onClick={openOutside}
                className={`w-full flex items-center gap-2 pl-5 pr-3 ${isTouch ? 'min-h-11' : 'min-h-8'} text-left hover:bg-app-hover focus-visible:bg-app-hover outline-none transition-colors`}
                data-testid="inbox-quiet-outside"
                data-count={outside}
              >
                <Bot size={13} className="flex-shrink-0 text-app-text-tertiary" aria-hidden="true" />
                <span className="text-compact text-app-text truncate">{tr('inbox.quiet.outside', { n: outside })}</span>
                <span className="text-compact text-app-text-muted truncate ml-auto flex-shrink min-w-0">{tr('inbox.quiet.outsideOpen')}</span>
              </button>
            </li>
          )}
        </ul>
      )}
      <button
        type="button"
        data-inbox-row=""
        tabIndex={-1}
        disabled={!busy}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={busy ? open : undefined}
        className={`w-full flex items-center gap-2 ${isTouch ? 'min-h-11 px-3.5 text-prose' : 'min-h-8.5 px-3 text-compact'} text-left text-app-text-secondary enabled:hover:bg-app-hover focus-visible:bg-app-hover outline-none transition-colors disabled:cursor-default`}
      >
        <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${busy ? STATUS_DOT.ok : 'bg-app-text-muted'}`} aria-hidden="true" />
        <span className="flex-1 truncate tabular-nums">{busy ? tr('inbox.quiet.working', { n: total }) : tr('bell.footer.idle')}</span>
        {hubDown && <span className="flex-shrink-0 text-app-text-muted" data-testid="bell-footer-hub">{hubDownLabel(downSince, now, tr)}</span>}
        {busy && <ChevronDown size={13} className={`flex-shrink-0 text-app-text-muted transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />}
      </button>
    </div>
  );
}

/** «hub fermo da 4 min»: how long the hub has been silent, in the words of the foot. */
function hubDownLabel(since: number | null, now: number, tr: ReturnType<typeof useT>): string {
  if (since === null) return tr('bell.footer.hubDown');
  const minutes = Math.floor((now - since) / 60_000);
  if (minutes < 1) return tr('bell.footer.hubDownNow');
  return tr('bell.footer.hubDownFor', { d: minutes < 60 ? tr('bell.time.min', { n: minutes }) : tr('bell.time.hours', { n: Math.floor(minutes / 60) }) });
}

/**
 * THE BAND OF THE HUB DOWN: read once in this window and silent now, the
 * panel lists Topics alone and says so. «Retry» reads the snapshot again,
 * which makes the server ask the hub at once instead of at its next tick.
 */
function HubDownBand() {
  const tr = useT();
  const { isTouch } = useMobile();
  const button = useBellButton();
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    setBusy(true);
    try { await retryHub(); } finally { setBusy(false); }
  };
  return (
    <div className={`flex items-center gap-2 flex-shrink-0 ${STATUS_CHIP.wait} ${isTouch ? 'py-2 pl-3.5 pr-2 text-prose' : 'py-1.5 pl-3 pr-2.5 text-compact'}`} role="status" data-testid="bell-hub-down">
      <CloudOff size={14} className="flex-shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">{tr('bell.hubDown')}</span>
      <button type="button" tabIndex={-1} disabled={busy} onClick={() => void retry()} className={button.secondary} data-testid="bell-hub-retry">
        {tr('bell.retry')}
      </button>
    </div>
  );
}

/**
 * A part of the hub that did not answer while the others did: its items were
 * not read, which is not the same as «nothing waits». Same band as the hub
 * down, with what is missing and «Retry».
 */
function HubUnreadBand({ topics }: { topics: HubLiveTopic[] }) {
  const tr = useT();
  const { isTouch } = useMobile();
  const button = useBellButton();
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    setBusy(true);
    try { await retryHub(); } finally { setBusy(false); }
  };
  return (
    <div className={`flex items-center gap-2 flex-shrink-0 ${STATUS_CHIP.wait} ${isTouch ? 'py-2 pl-3.5 pr-2 text-prose' : 'py-1.5 pl-3 pr-2.5 text-compact'}`} role="status" data-testid="bell-hub-unread" data-topics={topics.join(',')}>
      <CloudOff size={14} className="flex-shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">{tr('bell.unread', { what: topics.map((t) => tr(`bell.unread.${t}`)).join(', ') })}</span>
      <button type="button" tabIndex={-1} disabled={busy} onClick={() => void retry()} className={button.secondary} data-testid="bell-unread-retry">
        {tr('bell.retry')}
      </button>
    </div>
  );
}
