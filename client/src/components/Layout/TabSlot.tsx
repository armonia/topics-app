/**
 * THE PARTS OF A TAB THAT CARRY STATE: its one slot, the corner of its lead
 * icon, and the label's tooltip.
 *
 * A tab is three zones (TABSLOT-01): lead icon, label, slot. Before, every
 * signal sat in flow between the label and the edge (project marker, org
 * badge, board counts, the spawned-browser globe, the cloud, console and
 * download cues, the badge, the pin, the elapsed time, the loader, the freeze
 * word), and each one that appeared or changed text squeezed and moved the
 * label. On a busy project tab the label went to zero.
 *
 * Where each of them went:
 *  · the SLOT (`TabSlot`): freeze, working, attention, by `tabSlotSignal`; on
 *    hover or keyboard focus it becomes the one command, by `tabSlotCommand`;
 *  · the CORNER of the lead icon (`ProjectTabLead`, `BrowserTabCornerMark`):
 *    org sharing, a browser's kind or console errors, the project marker,
 *    zero width;
 *  · the TOOLTIP and the accessible name: pin, elapsed time, spawned browser,
 *    cloud, the exact board counts.
 *
 * They live here and not in `PaneTabBar` because each one calls hooks, and the
 * tab bar draws its tabs inside a `panes.map`.
 */
import '../../lib/chatWorkWords';
import { useState, type ReactNode } from 'react';
import { FolderTree } from 'lucide-react';
import { FACT_SIGNALS, signOf } from '../../lib/rowState';
import { useStandsWaiting } from '../../state/chatStandsWaiting';
import { useWaitingWords, type WaitingWords } from '../Shared/useWaitingWords';
import type { PaneType } from '../../types';
import { tabSlotCommand, tabSlotSignal } from '../../lib/tabSlot';
import { useT } from '../../hooks/useT';
import { openChatWithQuestions, sumQuestions, useQuestionsByChat } from '../../state/chatQuestions';
import { QuestionsChip } from '../Sidebar/QuestionsChip';
import { useChildRow, useTopicAtWork } from '../../state/childWork';
import { loaderArcClass, type LoaderState } from './loaderState';
import { useTopicLoaderState } from '../../state/agentActionHooks';
import { WorkCountChips } from '../Sidebar/BoardTileCounts';
import { childWork } from '../../lib/meterReading';
import { contextText, meterSentence, runningSentence, weightContext } from '../../lib/meterText';
import { usePanePendingStatus } from '../../contexts/PendingActionContext';
import { PendingActionRing } from '../Shared/PendingActionRing';
import { RenameField } from '../Shared/RenameField';
import { NotificationBadge } from '../Shared/NotificationBadge';
import { SwapFreezeLabel } from '../Shared/SwapFreezeLabel';
import { ProjectFavicon } from '../Shared/ProjectFavicon';
import { useProjectIcon } from '../Shared/projectIconStore';
import { useSharedOrg } from '../../lib/projectSharingStore';
import { SharedOrgBadge } from '../Shared/SharedOrgBadge';
import { endInlineRename, useInlineRename } from '../../state/inlineRename';
import { tabRenameKey } from '../../lib/renamePane';
import type { SwapFreezeView } from '../../state/swapFreeze';
import {
  useTopicLoading, useProjectLoading,
  useTerminalLoading, useBrowserLoading, useSessionActivity, useSubjectLastActivity, useProjectWorkStart,
} from '../../state/signals';
import { deriveSubjectTime, formatElapsedCompact } from '../../state/workLongevity';
import { ensurePaneUsageFresh } from '../../lib/paneUsage';
import { ROW_ACTION_BOX, ROW_ACTION_GLYPH, ON_FILL_TEXT_SOFT } from '../../lib/selectionStyles';
import {
  TopicStreamingSpinner, ProjectStreamingSpinner, TerminalStreamingSpinner, BrowserStreamingSpinner,
  SparkLoader,
} from './StreamingIndicator';
import { useBoardRunning, useBoardWaitGroups, useBoardWorkCounts, useTitleInForYou } from './BoardTabCounts';

/** The slot's width, in px. Fixed and always reserved (TABSLOT-02). */
const SLOT_PX = 20;

interface TabSlotProps {
  paneId: string;
  type: PaneType;
  /** The tab's name, for the accessible names of its commands. */
  label: string;
  topicId?: string;
  terminalSessionId?: string | null;
  projectPath?: string;
  /** The board this kanban tab counts, when it is a project board. */
  boardProjectPath?: string;
  freeze: SwapFreezeView | null;
  /** Unread / awaiting count the host composed for this tab. */
  attention: number;
  /** Tooltip of the attention number (a project names its children). */
  attentionTitle?: string;
  /** The chats whose questions this tab says: its own, or those a project out of sight holds. */
  askingChats?: readonly string[];
  onFill: boolean;
  closable: boolean;
  onClose: (paneId: string) => void;
  /** The composer's stop for this chat (`useChat.stopSession` via the layout). */
  onStop?: () => void;
}

const NO_CHATS: readonly string[] = [];

/**
 * The tab's last zone. Picks the per-type source of "working" (hooks cannot
 * be called by type inside one component) and hands the answer to `SlotView`.
 */
const Stopped = signOf('needs-you')!;
const Waits = signOf('waiting')!;

export function TabSlot(props: TabSlotProps) {
  if (props.type === 'chat') return <ChatSlot {...props} />;
  if (props.type === 'project') return <ProjectSlot {...props} />;
  if (props.type === 'terminal') return <TerminalSlot {...props} />;
  if (props.type === 'browser') return <BrowserSlot {...props} />;
  if (props.type === 'board' || props.type === 'kanban') return <BoardSlot {...props} />;
  return <SlotView {...props} working={false} glyph={null} />;
}

function ChatSlot(props: TabSlotProps) {
  const loading = useTopicLoading(props.topicId);
  // At work: its turn or a job it left (attention), or agents of its own at work
  // beneath it (a board agent's chat is idle in attention by rule 2, its agents are not).
  const { atWork, agents } = useTopicAtWork(props.topicId);
  // Parked on a question for the user: a bell on the tab face, not only in the tooltip.
  const waiting = useSessionActivity(props.topicId ?? undefined)?.tier === 'input';
  // With its turn closed on something that is not the person: the hourglass, not the mark of work.
  const stands = useStandsWaiting(props.topicId ?? undefined);
  const words = useWaitingWords(props.topicId ?? '');
  const standsBy = stands && (words ?? true);
  // The ring around its agents' number: the chat that waits for them is pending, not working.
  const ringState = useTopicLoaderState(props.topicId ?? undefined) ?? 'working';
  return (
    <SlotView
      {...props}
      waiting={waiting}
      standsBy={standsBy}
      working={atWork && !(stands && agents === 0)}
      agents={agents}
      ringState={ringState === 'waiting' ? 'working' : ringState}
      canStop={loading && !!props.onStop}
      glyph={<TopicStreamingSpinner topicId={props.topicId} onFill={props.onFill} />}
    />
  );
}

function ProjectSlot(props: TabSlotProps) {
  // Not gated on the tab being open: the glyph is the same one the sidebar row draws.
  const path = props.projectPath;
  const loading = useProjectLoading(path);
  return (
    <SlotView
      {...props}
      working={loading}
      glyph={<ProjectStreamingSpinner projectPath={path} onFill={props.onFill} />}
    />
  );
}

function TerminalSlot(props: TabSlotProps) {
  const working = useTerminalLoading(props.terminalSessionId ?? undefined);
  return <SlotView {...props} working={working} glyph={<TerminalStreamingSpinner sessionId={props.terminalSessionId ?? undefined} />} />;
}

function BrowserSlot(props: TabSlotProps) {
  const working = useBrowserLoading(props.paneId);
  return <SlotView {...props} working={working} glyph={<BrowserStreamingSpinner paneId={props.paneId} />} />;
}

/**
 * A board says its three numbers (`boardWorkCounts`), the same chips as the
 * sidebar's Board tile and project sub-tab: what needs you (the cards the board
 * itself paints amber, ATTN-16) with the still amber mark, what
 * works with the working loader, what waits on something that is not you
 * (checks, the land queue, a condition) with the pending loader. No single
 * generic loader any more: one ring could not say which of the three it was.
 * The tooltip says what each number is made of.
 */
function BoardSlot(props: TabSlotProps) {
  const tr = useT();
  const projectPath = props.type === 'kanban' ? props.boardProjectPath : undefined;
  const waits = useBoardWaitGroups(projectPath);
  const counts = useBoardWorkCounts(projectPath);
  const quiet = useTitleInForYou(projectPath);
  const working = counts.find((c) => c.kind === 'working')?.n ?? 0;
  const pending = counts.find((c) => c.kind === 'pending')?.n ?? 0;
  const timeLeft = runningSentence(tr, useBoardRunning(projectPath));
  const summary = [
    ...waits.map((g) => tr(`attention.board.reason.${g.status}`, { n: g.count })),
    ...(working > 0 ? [`${tr('board.counts.working', { n: working })}${timeLeft ? ` (${timeLeft})` : ''}`] : []),
    ...(pending > 0 ? [tr('board.counts.pending', { n: pending })] : []),
  ].join(' · ');
  return (
    <SlotView
      {...props}
      working={false}
      counts={counts.length > 0 && !quiet ? (
        <span title={summary || undefined}><WorkCountChips counts={counts} testIdPrefix="tab-board" /></span>
      ) : undefined}
      glyph={null}
    />
  );
}

function SlotView({
  paneId, type, label, freeze, attention, attentionTitle, onFill, closable, onClose, onStop,
  working, agents = 0, canStop = false, waiting = false, standsBy = false, glyph, attentionTestId, workingTestId, workingCount, counts, ringState = 'working', askingChats = NO_CHATS,
}: TabSlotProps & {
  working: boolean;
  /** A board's per-state numbers: they take the signal's place, and the slot grows to hold them. */
  counts?: ReactNode;
  /** The state of the ring drawn around the agents' number (`useTopicLoaderState`). */
  ringState?: LoaderState;
  /** Agents at work for this tab's subject: the number in the ring when nothing asks for you. */
  agents?: number;
  canStop?: boolean;
  /** Chat parked on a question for the user: the bell shows when nothing else takes the slot. */
  waiting?: boolean;
  /** It waits for something that is not the person. */
  standsBy?: boolean | WaitingWords;
  /** The type's own loader, drawn when working and nothing asks for you. */
  glyph: ReactNode;
  attentionTestId?: string;
  workingTestId?: string;
  /** What the ring stands for when it is a count (board cards in progress). */
  workingCount?: number;
}) {
  const tr = useT();
  const pendingStatus = usePanePendingStatus(paneId);
  const signal = tabSlotSignal({ frozen: !!freeze, working, attention: counts ? 0 : attention, agents });
  const showCounts = !!counts && signal.kind !== 'freeze';
  const asks = sumQuestions(useQuestionsByChat(), askingChats);
  const showQuestions = asks.chats.length > 0 && signal.kind !== 'freeze';
  const command = tabSlotCommand({ canStop, closable, isProject: type === 'project' });
  const display = signal.kind === 'working' || signal.kind === 'attention'
    ? (signal.count > 99 ? '99+' : String(signal.count))
    : '';

  return (
    // Divs, not spans, for every box around the signal: a text locator on the
    // tab ("the span that reads 3") must find the number and nothing else.
    <div className="tab-slot" data-testid="pane-tab-slot" data-signal={showCounts ? 'counts' : signal.kind} data-command={command ?? undefined} data-wide={showCounts || showQuestions ? '' : undefined}>
      <div className="tab-slot-signal">
        {/* A chat's own tab brings its deck in sight on the same press; a project's has to say which chat. */}
        {showQuestions && (
          <QuestionsChip topicIds={askingChats} onFill={onFill} {...(type === 'project' ? { onOpen: openChatWithQuestions } : { ownId: askingChats[0], going: (working || !!standsBy) && asks.blocking === 0 })} />
        )}
        {showCounts && counts}
        {signal.kind === 'freeze' && freeze && <SwapFreezeLabel freeze={freeze} variant="glyph" />}
        {signal.kind === 'working' && signal.count === 0 && signal.agents === 0 && (
          <div className="inline-flex" data-testid={workingTestId} data-count={workingCount}>{glyph}</div>
        )}
        {signal.kind === 'working' && signal.count === 0 && signal.agents > 0 && (
          // THE RING AROUND THE AGENTS: how many work for this tab, in the
          // loader's own ink, so it never reads as the number of what asks
          // for you (that one is the text ink, and outranks it).
          <div
            className="relative inline-flex items-center justify-center"
            style={{ width: SLOT_PX, height: SLOT_PX }}
            data-loader-state={ringState}
            data-testid="pane-tab-agents"
            data-agents={signal.agents}
            title={tr(signal.agents === 1 ? 'topic.waitLine.agentsOne' : 'topic.waitLine.agentsMany', { n: signal.agents })}
          >
            <div className="absolute inset-0 flex">
              <SparkLoader size={SLOT_PX} state={ringState} onFill={onFill} hollow />
            </div>
            <span
              className={`relative ${signal.agents > 99 ? 'text-nano tracking-tight' : 'text-mini'} font-semibold leading-none tabular-nums cap-box ${loaderArcClass(ringState, onFill)}`}
              aria-label={tr(signal.agents === 1 ? 'topic.waitLine.agentsOne' : 'topic.waitLine.agentsMany', { n: signal.agents })}
            >
              {signal.agents > 99 ? '99+' : signal.agents}
            </span>
          </div>
        )}
        {signal.kind === 'working' && signal.count > 0 && (
          // THE RING AROUND THE NUMBER: working and asking for you at once,
          // in one slot. The same orbit as the loader, at the slot's size.
          <div
            className="relative inline-flex items-center justify-center"
            style={{ width: SLOT_PX, height: SLOT_PX }}
            data-loader-state="working"
            data-testid={workingTestId}
            data-count={workingCount}
            title={attentionTitle}
          >
            {/* The orbit's own box is `relative`, and a class passed to it
                cannot win over that: the wrapper takes it out of flow, or it
                becomes a flex item squeezed beside the number. */}
            <div className="absolute inset-0 flex">
              <SparkLoader size={SLOT_PX} onFill={onFill} hollow />
            </div>
            <span
              data-notification-count={display}
              data-testid={attentionTestId}
              // "99+" at the micro step is 20.1px, a hair wider than the ring:
              // three figures drop to nano, as they do in the badge.
              className={`relative ${display.length > 2 ? 'text-nano tracking-tight' : 'text-mini'} font-semibold leading-none tabular-nums cap-box ${onFill ? ON_FILL_TEXT_SOFT : 'text-app-text'}`}
              aria-label={tr('names.unread', { n: signal.count })}
            >
              {display}
            </span>
          </div>
        )}
        {waiting && asks.blocking === 0 && signal.kind === 'none' && (
          <Stopped size={SLOT_PX - 4} className={onFill ? ON_FILL_TEXT_SOFT : FACT_SIGNALS['needs-you'].ink} aria-label={tr('sidebar.state.needsYou')} data-testid="pane-tab-waiting" />
        )}
        {standsBy && !waiting && !showQuestions && signal.kind === 'none' && (
          <div className={`inline-flex ${onFill ? ON_FILL_TEXT_SOFT : FACT_SIGNALS.waiting.ink}`} role="img" aria-label={tr('chat.now.waits')} title={standsBy === true ? tr('chat.now.waits') : standsBy.text} data-testid="pane-tab-stands-by" data-loader-state="pending" data-waiting-on={standsBy === true ? undefined : standsBy.on}>
            <Waits size={SLOT_PX - 6} aria-hidden="true" />
          </div>
        )}
        {signal.kind === 'attention' && (
          <NotificationBadge count={signal.count} variant={onFill ? 'onFill' : 'default'} title={attentionTitle} testId={attentionTestId} compact />
        )}
      </div>
      {command && (
        <div className="tab-slot-command" data-pending={pendingStatus ? 'true' : undefined}>
          {command === 'stop' ? (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onStop?.(); }}
              className={`${ROW_ACTION_BOX} tap-expand-y flex-shrink-0 inline-flex items-center justify-center rounded-full hover:bg-black/10 dark:hover:bg-white/10 transition-colors cursor-pointer`}
              title={tr('tab.stopTurn')}
              aria-label={tr('tab.stopTurnOn', { name: label })}
              data-testid="pane-tab-stop"
            >
              {/* A filled square: the universal stop, told apart from the
                  close ring by its shape at a glance. */}
              <span className="bg-app-text rounded-[2px]" style={{ width: 8, height: 8 }} />
            </button>
          ) : (
            <PendingActionRing
              status={pendingStatus}
              size={ROW_ACTION_GLYPH}
              boxClassName={ROW_ACTION_BOX}
              className="tap-expand-y"
              testId="pane-tab-close"
              onIdleClick={() => onClose(paneId)}
              idleTitle={tr('tab.close')}
              // The NAME, not the id. The prefix stays first because locators
              // hook onto it and a spoken action comes before its subject.
              idleAriaLabel={tr('tab.closeNamed', { name: label })}
              pendingTitle={tr('tab.cancelClose')}
              pendingAriaLabel={tr('tab.cancelClose')}
            />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A project tab's lead icon, with its corner mark (TABSLOT-03, CHROME-14).
 *
 * A project with a shipped icon shows it, and the "this is a project" marker
 * rides on its corner. Without one, the project-type glyph IS the lead icon,
 * so the marker is always there and the box is always 14px: an icon that was
 * zero wide until the probe answered moved the label when it did. The corner
 * holds one mark at a time, and the org warning wins over the marker, because
 * it is the one that says somebody else reads this session.
 *
 * On the title row (`titled`) the icon stands alone: the place already says
 * project, and the marker over a logo was a smudge (1/1).
 */
export function ProjectTabLead({ path, onFill, titled }: { path: string; onFill: boolean; titled?: boolean }) {
  const tr = useT();
  const { status } = useProjectIcon(path);
  const org = useSharedOrg(path);
  const ink = onFill ? ON_FILL_TEXT_SOFT : 'text-app-text-secondary';
  return (
    <span className="relative flex items-center justify-center w-3.5 h-3.5 flex-shrink-0">
      {status === 'none' ? (
        <span className={`flex ${ink}`} data-testid="tab-project-marker" title={tr('tab.project')} aria-label={tr('tab.project')} role="img">
          <FolderTree size={14} />
        </span>
      ) : (
        <ProjectFavicon path={path} size={14} />
      )}
      {org ? (
        <span className="tab-corner-mark bg-app-bg text-app-text-secondary ring-1 ring-app-bg">
          <SharedOrgBadge path={path} size={8} />
        </span>
      ) : status !== 'none' && !titled && (
        <span className="tab-corner-mark bg-app-bg text-app-text-secondary ring-1 ring-app-bg" data-testid="tab-project-marker" title={tr('tab.project')} aria-label={tr('tab.project')} role="img">
          <FolderTree size={8} />
        </span>
      )}
    </span>
  );
}

/**
 * The label: the only zone that flexes, with a floor of 56px (TABSLOT-01).
 *
 * Its tooltip now also carries what left the tab's face, the elapsed time
 * above all. It is read when the pointer arrives rather than ticking on every
 * tab: a clock nobody looks at is not worth a render every few seconds.
 */
export function TabLabel({
  title, subjectId, projectPath, className, onClick, sheetDoor, children,
}: {
  title: string;
  /** Chat topic or terminal session whose time the tooltip tells. */
  subjectId?: string | null;
  /** A closed project folder: the oldest turn still running inside. */
  projectPath?: string;
  className: string;
  onClick?: (e: React.MouseEvent) => void;
  sheetDoor?: boolean;
  children: ReactNode;
}) {
  const tr = useT();
  const activity = useSessionActivity(subjectId ?? undefined);
  const lastActivityAt = useSubjectLastActivity(subjectId ?? undefined);
  const projectStart = useProjectWorkStart(projectPath);
  const [hoveredAt, setHoveredAt] = useState(0);
  // A sub-agent's own tab: what is left of its work and what it weighs, from the rows its chat's strip shows.
  const child = useChildRow(subjectId);
  let elapsed = '';
  if (hoveredAt > 0) {
    if (projectStart) {
      const label = formatElapsedCompact(hoveredAt - projectStart);
      if (label) elapsed = tr('activity.runningFor', { label, approx: '' });
    } else {
      const time = deriveSubjectTime(activity, lastActivityAt, hoveredAt);
      const label = time ? formatElapsedCompact(time.ms) : '';
      if (time && label) {
        elapsed = time.kind === 'working'
          ? tr('activity.runningFor', { label, approx: time.approx ? tr('activity.atLeast') : '' })
          : time.kind === 'waiting'
            ? tr('activity.waitingFor', { label })
            : tr('activity.finishedAgo', { label });
      }
    }
  }
  if (child && hoveredAt > 0) {
    // Its time against its estimate says how long it has run: the turn's own clock next to it was a second number.
    elapsed = [meterSentence(tr, childWork(child), hoveredAt), contextText(tr, weightContext(child.weight))].filter(Boolean).join('\n');
  }
  return (
    <span
      // A stable anchor for whoever counts tabs from outside: layout
      // utilities are shared with file-tree and git rows.
      data-testid="pane-tab-label"
      // One of the doors of the browser sheet: pressed while the sheet is
      // open, it closes it instead of opening it again.
      data-sheet-door={sheetDoor ? '' : undefined}
      className={className}
      onClick={onClick}
      onMouseEnter={() => { ensurePaneUsageFresh(); setHoveredAt(Date.now()); }}
      title={elapsed ? `${title}\n${elapsed}` : title}
    >
      {children}
    </span>
  );
}

/**
 * A browser tab's words: the page's name, then its address in the quieter ink
 * (BROWSER-TAB-ADDRESS-01). Short of room the address is the first to give, and
 * under a few letters it leaves whole (`.tab-words`, index.css); the name is cut
 * only after. Without an address there is no box at all.
 */
export function TabWords({ address, hint, grow, onClick, children }: {
  address: string;
  /** The name's own hint, on the address too: resting anywhere on the words says the whole address. */
  hint?: string;
  /** In the strip the words take the tab's width, in a title only their own. */
  grow: boolean;
  onClick?: (e: React.MouseEvent) => void;
  children: ReactNode;
}) {
  if (!address) return children;
  return (
    <span className={`tab-words ${grow ? 'flex-1' : 'flex-initial'}`}>
      {children}
      <span data-testid="pane-tab-address" data-sheet-door="" title={hint} className={`truncate font-normal text-app-text-secondary ${onClick ? 'cursor-text' : ''}`} onClick={onClick}>
        {address}
      </span>
    </span>
  );
}

/** The label, or its field while the tab is being renamed. The text keeps its
 *  place, unseen, under the field: it gives the box its width, so nothing jumps
 *  as the field opens and a title's grows with what is typed. */
export function TabRename({ paneId, name, children }: { paneId: string; name: string; children: ReactNode }) {
  const save = useInlineRename(tabRenameKey(paneId));
  return save ? <TabNameField paneId={paneId} name={name} onSave={save} /> : children;
}

function TabNameField({ paneId, name, onSave }: { paneId: string; name: string; onSave: (name: string) => unknown }) {
  const tr = useT();
  const [draft, setDraft] = useState(name);
  return (
    <span className="relative flex min-w-32 flex-1 items-center">
      <span className="invisible overflow-hidden whitespace-pre" aria-hidden="true">{draft}</span>
      {/* The field's own padding falls outside the text's box, on both sides. */}
      <span className="absolute -inset-x-1 flex">
        <RenameField value={name} onSave={onSave} onDraft={setDraft} onDone={() => endInlineRename(tabRenameKey(paneId))} ariaLabel={tr('tab.newName')} className="h-6 w-full" />
      </span>
    </span>
  );
}
