/**
 * WHAT WEIGHS, AS A TREE: one component for the three places that show it. The
 * Processes view hands it no session and gets the whole machine; a card's panel
 * and a chat hand it theirs and get that branch. Same row, same numbers.
 *
 * Every row is the sum of what it contains, and what nobody can claim is
 * written as such. The rules of the order are in `lib/consumptionTree.ts`.
 *
 * The one command is on a SESSION, never on a process: Stop, after an inline
 * confirmation that names it (a card is parked through its board, a turn is
 * aborted as its own Stop does).
 */
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import {
  AppWindow, ArrowUpRight, Bot, Box, CalendarClock, ChevronsDown, ChevronsUp, CircleHelp, Clock, Cloud, CloudOff, Copy, Folder, Hash, MessageSquare, Monitor, Pause, Server, Square, SquareKanban,
  SquareTerminal, Sprout, TriangleAlert, Unlink, Zap, type LucideIcon,
} from 'lucide-react';
import { useConsumptionTree } from '../../hooks/useConsumptionTree';
import { useDrawn } from '../../hooks/useOnScreen';
import { useT } from '../../hooks/useT';
import { chatApi } from '../../lib/api';
import { boardApi } from '../../lib/board';
import { isSession, isTopicsService, memoryPastTotal, moveInTree, stopTarget, treeMem, treePct, treeRows, treeStatus, treeTitle, type StopTarget, type TreeKind, type TreeNode, type TreeRow, type TreeStatus } from '../../lib/consumptionTree';
import { minutesText } from '../../lib/minutesText';
import { addCatalogue } from '../../lib/i18n';
import CONSUMPTION_EN from '../../lib/i18n-consumption-en';
import CONSUMPTION_IT from '../../lib/i18n-consumption-it';
import { formatMem } from '../../lib/machineProcesses';
import { openTaskInApp } from '../../lib/openTaskLink';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { STATUS_ICON, STATUS_INK } from '../../lib/statusVisual';
import { useChildren } from '../../state/childWork';
import { useSubjectWork } from '../../state/subjectWork';
import { useSharedNowSelect } from '../../state/useSharedNow';
import { Button } from '../../ui/primitives/Button';
import { WorkCell } from '../Board/WorkMeter';
import { ReadRetry } from '../Shared/NotRead';
import { useCopyWithToast, useObjectMenu } from '../Shared/ObjectMenu';
import { SECTION, SECTION_HEAD } from './processesStyles';

addCatalogue('it', CONSUMPTION_IT);
addCatalogue('en', CONSUMPTION_EN);

const QUIET = 'text-app-text-secondary';
/** From this many points of the machine a figure is bold: the eye lands on what weighs. */
const HEAVY_POINTS = 5;
/** A finger has no «leaves»: the list stays still this long after the last touch. */
const TOUCH_HOLD_MS = 10_000;

const ICONS: Partial<Record<TreeKind, LucideIcon>> = {
  machine: Monitor, topics: Zap, project: Folder, chat: MessageSquare, card: SquareKanban, channel: Hash, terminal: SquareTerminal,
  subagent: Bot, command: SquareTerminal, ended: Clock, collected: Clock, service: Server, share: Server, automations: CalendarClock, detached: Unlink, app: AppWindow, other: AppWindow, unattributed: CircleHelp, far: Cloud,
};

const LOOKS: Record<TreeStatus['look'], { icon: LucideIcon | null; ink: string }> = {
  working: { icon: Zap, ink: STATUS_INK.working },
  agents: { icon: Bot, ink: STATUS_INK.working },
  wait: { icon: STATUS_ICON.wait, ink: `${STATUS_INK.wait} font-medium` },
  orphan: { icon: null, ink: `${STATUS_INK.wait} font-medium` },
  queue: { icon: STATUS_ICON.pending, ink: QUIET },
  far: { icon: Cloud, ink: QUIET },
  quiet: { icon: null, ink: QUIET },
  over: { icon: TriangleAlert, ink: `${WARNING_TEXT} font-medium` },
  learning: { icon: Sprout, ink: QUIET },
};

/** Who opens a row, resolved: a sub-agent is known to the server by its session key, to the app by its chat or terminal. */
interface Subject { topicId?: string; terminalId?: string }

function useSubjects(): (n: TreeNode) => Subject {
  const children = useChildren();
  return useMemo(() => {
    const byKey = new Map<string, Subject>();
    for (const c of children.values()) {
      if (c.runtime === 'topics') byKey.set(`topic:${c.id.slice(0, 8)}`, { topicId: c.id });
      else byKey.set(c.id, { terminalId: c.id });
    }
    return (n) => (n.kind === 'subagent' ? byKey.get(n.open?.sessionKey ?? '') ?? {} : { topicId: n.open?.topicId, terminalId: n.open?.terminalId });
  }, [children]);
}

function opener(n: TreeNode, subject: Subject): (() => void) | null {
  const { cardId } = n.open ?? {};
  if (cardId) return () => openTaskInApp({ taskId: cardId });
  if (subject.topicId) return () => window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId: subject.topicId, mode: 'permanent', reveal: true } }));
  if (subject.terminalId) return () => window.dispatchEvent(new CustomEvent('topics:open-terminal-pane', { detail: { sessionId: subject.terminalId, name: n.title } }));
  return null;
}

/** How long, and against what: the card's own work where there is one, else the time since it started. */
function TimeCell({ node: n, subject }: { node: TreeNode; subject: Subject }) {
  const work = useSubjectWork(subject.topicId ?? subject.terminalId);
  if (work) return <WorkCell work={work} />;
  const timed = n.kind === 'subagent' || n.kind === 'detached' || n.kind === 'command' || n.kind === 'process' || (isSession(n.kind) && n.kind !== 'card' && n.state !== 'idle');
  return timed && n.startedAt !== null ? <Since at={n.startedAt} /> : null;
}

function Since({ at }: { at: number }) {
  const tr = useT();
  const minutes = useSharedNowSelect((now) => Math.max(0, Math.floor((now - at) / 60_000)), true);
  return <span className={`text-mini ${QUIET}`}>{minutesText(tr, minutes)}</span>;
}

/** A hint only where the text is cut: over a word read whole it says nothing and covers the row below. Set before the app's tooltip looks for it. */
function hintIfCut(e: PointerEvent) {
  const text = (e.target as HTMLElement).closest<HTMLElement>('[data-cut-hint]');
  if (!text) return;
  if (text.scrollWidth > text.clientWidth + 1) text.title = text.textContent ?? '';
  else text.removeAttribute('title');
}

const BAR_INK: Partial<Record<TreeKind, string>> = { topics: 'text-primary', unattributed: WARNING_TEXT };

function Bar({ row }: { row: TreeRow }) {
  const { node: n, side } = row;
  const unknown = n.kind === 'unattributed' || n.kind === 'collected' || (n.kind === 'ended' && isTopicsService(row.parent));
  return (
    <span aria-hidden="true" data-testid="consumption-bar" className="consumption-bar h-1.5 flex-none overflow-hidden rounded-full bg-black/10 dark:bg-white/15">
      <span className={`block h-full rounded-full ${BAR_INK[side] ?? QUIET} ${unknown ? 'consumption-unknown' : 'bg-current'}`} style={{ width: `${Math.min(100, n.cpuPct ?? 0)}%` }} />
    </span>
  );
}

/** A finger needs a taller command than a row of the list. */
const ACTION = 'pointer-coarse:h-9 pointer-coarse:px-3';

function Row({ row, active, subject, branch, onToggle, onFocus, onAsk }: {
  row: TreeRow; active: boolean; subject: Subject; branch: boolean; onToggle: (id: string) => void; onFocus: (id: string) => void; onAsk: (id: string) => void;
}) {
  const tr = useT();
  const { node: n, level, open, gone } = row;
  const Icon = ICONS[n.kind] ?? Box;
  const title = treeTitle(tr, row);
  const status = treeStatus(row);
  const look = status && LOOKS[status.look];
  const word = status && tr(status.key, status.vars);
  const show = branch && level === 0 ? null : opener(n, subject);
  const stop = gone ? null : stopTarget(n);
  const strong = level <= (branch ? 0 : 1) && !gone;
  const unknown = n.kind === 'unattributed';
  // A project has no «how long»: its weight sentence takes that column too, so it is read whole.
  const wide = status?.look === 'over';
  const copy = useCopyWithToast();
  // The row's own verbs, and its name: Stop asks first here too.
  const menu = useObjectMenu({
    label: title,
    testId: 'consumption-row-menu',
    items: [
      show && { id: 'open', label: tr('objectMenu.open'), icon: ArrowUpRight, run: show },
      open !== null && { id: 'toggle', label: tr(open ? 'objectMenu.collapse' : 'objectMenu.expand'), icon: open ? ChevronsUp : ChevronsDown, run: () => onToggle(n.id) },
      { id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(title) },
      stop && { id: 'stop', label: tr('consumption.stop'), icon: Square, separated: true, danger: true, run: () => onAsk(n.id) },
    ],
  });
  return (
    <div
      {...menu.target}
      role="row" aria-level={level + 1} aria-posinset={row.position} aria-setsize={row.siblings} aria-expanded={open ?? undefined} tabIndex={active ? 0 : -1}
      data-row={n.id} data-kind={n.kind} data-state={n.state ?? undefined} data-gone={gone || undefined} data-testid="consumption-row"
      onFocus={(e) => { if (e.target === e.currentTarget) onFocus(n.id); }}
      // The menu is a portal inside this row, and its clicks bubble here.
      onClick={(e) => { if (open !== null && e.currentTarget.contains(e.target as globalThis.Node)) onToggle(n.id); }}
      className={`consumption-grid group/row relative min-h-7.5 border-b border-app-border-subtle pl-2 pr-3 text-compact tabular-nums text-app-text last:border-b-0 hover:bg-app-hover @max-md/consumption:py-0.75 pointer-coarse:min-h-11.5 ${open === null ? '' : 'cursor-pointer'} ${gone ? 'opacity-60' : ''}`}
    >
      <span role="gridcell" className="flex min-w-0 items-center self-stretch">
        {Array.from({ length: level }, (_, i) => <span key={i} aria-hidden="true" className="ml-2.25 w-1.75 flex-none self-stretch border-l border-app-border @max-3xl/consumption:ml-1.5 @max-3xl/consumption:w-1.5 @max-md/consumption:ml-1 @max-md/consumption:w-1.25" />)}
        <FoldArrow open={open === true} className={`mx-1 ${QUIET} ${open === null ? 'invisible' : ''}`} />
        <Icon size={15} aria-hidden="true" className={`mr-1.75 flex-none ${unknown ? WARNING_TEXT : QUIET}`} />
        <span className="min-w-0">
          <span className={`block truncate ${level === 0 ? 'text-body' : ''} ${strong ? 'font-semibold' : !branch && level === 2 ? 'font-medium' : ''} ${unknown ? WARNING_TEXT : n.kind === 'light' || n.state === 'idle' ? QUIET : ''}`} data-cut-hint data-testid="consumption-title">{title}</span>
          {status && <span className={`hidden truncate text-mini @max-md/consumption:block ${look!.ink}`}>{word}</span>}
        </span>
      </span>
      <span role="gridcell" data-testid="consumption-state" className={`flex min-w-0 items-center gap-1.25 @max-md/consumption:hidden ${wide ? 'col-span-2 @max-xl/consumption:col-span-1' : ''} ${look?.ink ?? ''} ${show || stop ? 'group-hover/row:opacity-0 group-focus-visible/row:opacity-0 group-has-[:focus-visible]/row:opacity-0 pointer-coarse:group-focus-within/row:opacity-0' : ''}`}>
        {look?.icon && <look.icon size={13} aria-hidden="true" className="flex-none @max-xl/consumption:hidden" />}
        {status && <span className="truncate" data-cut-hint>{word}</span>}
      </span>
      {!wide && <span role="gridcell" data-testid="consumption-time" className="min-w-0 @max-xl/consumption:hidden">{!gone && <TimeCell node={n} subject={subject} />}</span>}
      <span role="gridcell" className="flex items-center justify-end gap-1.75">
        {n.cpuPct !== null && <Bar row={row} />}
        <span data-testid="consumption-cpu" className={`min-w-10.5 text-right ${strong || (n.cpuPct ?? 0) >= HEAVY_POINTS ? 'font-semibold' : ''}`}>{treePct(n.cpuPct)}</span>
      </span>
      <span role="gridcell" data-testid="consumption-memory" className={`truncate text-right ${QUIET} @max-md/consumption:hidden`}>{treeMem(n.memMB)}</span>
      <span role="gridcell" data-testid="consumption-quota" className={`truncate text-right ${QUIET} @max-xl/consumption:hidden`}>{treePct(n.quotaPct)}</span>
      {(show || stop) && (
        // A press on a command is not a press on the row, which opens and closes it.
        <span role="gridcell" onClick={(e) => e.stopPropagation()} className="consumption-actions @max-md/consumption:bg-surface invisible flex items-center gap-1 group-hover/row:visible group-focus-visible/row:visible group-has-[:focus-visible]/row:visible pointer-coarse:group-focus-within/row:visible">
          {show && (
            <Button size="compact" icon={ArrowUpRight} tabIndex={active ? 0 : -1} className={ACTION} label={tr('consumption.openTitle', { title })} title={tr('consumption.openTitle', { title })} onClick={show} testId="consumption-open">
              <span className="@max-3xl/consumption:hidden">{tr('consumption.open')}</span>
            </Button>
          )}
          {stop && <Button size="compact" icon={Square} tabIndex={active ? 0 : -1} className={ACTION} label={tr('consumption.stopTitle', { title })} onClick={() => onAsk(n.id)} testId="session-stop">{tr('consumption.stop')}</Button>}
        </span>
      )}
      {menu.menu}
    </div>
  );
}

/** Stop asks first, on a line of its own under the row it is about. */
function StopConfirm({ target, title, onClose }: { target: StopTarget; title: string; onClose: () => void }) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const ask = tr(target.kind === 'card' ? 'consumption.stopAskCard' : 'consumption.stopAskChat', { title });
  const stop = async () => {
    setBusy(true);
    try {
      if (target.kind === 'card') await boardApi.stop(target.boardId, target.cardId);
      else await chatApi.abort(target.sessionKey);
      onClose();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  return (
    <div role="row" data-testid="session-stop-confirm" className="border-b border-app-border-subtle px-3 py-1.5 text-compact">
      <div role="gridcell" className="flex flex-wrap items-center justify-end gap-2">
        <span className="min-w-0 flex-1 text-app-text">
          {ask}
          {failure && <span role="alert" className={`block text-mini ${DANGER_TEXT}`} data-testid="session-stop-failed">{tr('consumption.stopFailed', { why: failure })}</span>}
        </span>
        <Button size="compact" className={ACTION} onClick={busy ? false : () => void stop()} testId="session-stop-confirm-yes">{tr('consumption.stop')}</Button>
        {/* The question is what one came for: the focus goes to the answer that changes nothing. */}
        <Button size="compact" autoFocus className={ACTION} onClick={busy ? false : onClose} testId="session-stop-confirm-cancel">{tr('consumption.stopCancel')}</Button>
      </div>
    </div>
  );
}

/** The figures of the first row, for what stands beside the tree; null = there is no branch, undefined = no answer yet. */
export type TreeFigures = { memMB: number | null } | null | undefined;

export function ConsumptionTree({ session = null, className = '', onFigures }: { session?: string | null; className?: string; onFigures?: (figures: TreeFigures) => void }) {
  const tr = useT();
  const [shown, surface] = useDrawn();
  const { state, dispatch, failing, read, reread } = useConsumptionTree(session, shown);
  const rows = useMemo(() => treeRows(state), [state]);
  const memoryOver = memoryPastTotal(state.root);
  const answered = read || failing;
  const branch = state.root !== null;
  const memMB = state.root?.memMB ?? null;
  // Before the paint: a reader of these figures never shows the previous reading beside this one.
  useLayoutEffect(() => onFigures?.(branch ? { memMB } : answered ? null : undefined), [onFigures, answered, branch, memMB]);
  const subjectOf = useSubjects();
  const list = useRef<HTMLDivElement>(null);
  const reading = useRef({ pointer: false, keys: false, touch: undefined as ReturnType<typeof setTimeout> | undefined });
  const [chosen, setChosen] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const active = rows.some((r) => r.node.id === chosen) ? chosen : rows[0]?.node.id;

  const hold = (change: Partial<typeof reading.current>) => {
    Object.assign(reading.current, change);
    const { pointer, keys, touch } = reading.current;
    dispatch({ type: 'hold', held: pointer || keys || touch !== undefined });
  };
  const focusRow = (id: string) => [...(list.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])].find((el) => el.dataset.row === id)?.focus();
  const onTouch = (e: PointerEvent) => {
    if (e.pointerType === 'mouse') return;
    clearTimeout(reading.current.touch);
    hold({ touch: setTimeout(() => hold({ touch: undefined }), TOUCH_HOLD_MS) });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const id = (e.target as HTMLElement).dataset.row;
    if (!id) return;
    if (!reading.current.keys) hold({ keys: true });
    const row = rows.find((r) => r.node.id === id);
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const show = row && e.key === 'Enter' ? opener(row.node, subjectOf(row.node)) : null;
      if (show) show();
      else if (row && row.open !== null) dispatch({ type: 'toggle', id });
      return;
    }
    const move = moveInTree(rows, id, e.key);
    if (!move) return;
    e.preventDefault();
    if ('toggle' in move) dispatch({ type: 'toggle', id: move.toggle });
    else focusRow(move.to);
  };

  if (session !== null && !state.root) return null;
  const title = tr(session === null ? 'consumption.tree' : 'consumption.branch');
  const HeadIcon = session === null ? Monitor : Zap;
  return (
    <section ref={surface} aria-label={title} className={`${SECTION} @container/consumption ${className}`} data-testid="consumption-tree">
      <div className={SECTION_HEAD}>
        <HeadIcon size={15} className={`flex-none ${QUIET}`} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-compact font-semibold text-app-text-heading">{title}</span>
        {state.held && <span className={`flex flex-none items-center gap-1.5 text-mini ${QUIET}`} data-testid="consumption-held"><Pause size={12} aria-hidden="true" />{tr('consumption.held')}</span>}
      </div>
      {failing && <div role="status" className={`flex items-center gap-2 border-b border-app-border-subtle px-2.5 py-1.5 text-compact ${WARNING_TEXT}`} data-testid="consumption-unread"><CloudOff size={14} className="flex-none" aria-hidden="true" /><span className="min-w-0 flex-1">{tr('consumption.unread')}</span><ReadRetry source={{ reread }} testId="consumption-again" /></div>}
      {!state.root && !failing && <div className={`px-3 py-3 text-compact ${QUIET}`}>{tr(read ? 'consumption.unreadable' : 'consumption.reading')}</div>}
      {state.root && (
        <div
          ref={list} role="treegrid" aria-label={title} onKeyDown={onKeyDown} onPointerDown={onTouch} onPointerOver={hintIfCut}
          onPointerEnter={(e) => { if (e.pointerType === 'mouse') hold({ pointer: true }); }}
          onPointerLeave={(e) => { if (e.pointerType === 'mouse') hold({ pointer: false, keys: false }); }}
          onBlur={(e) => { if (reading.current.keys && !e.currentTarget.contains(e.relatedTarget)) hold({ keys: false }); }}
        >
          <div role="row" className={`consumption-grid h-7.5 border-b border-app-border pl-3.5 pr-3 text-mini ${QUIET}`}>
            <span role="columnheader">{tr('consumption.col.name')}</span>
            <span role="columnheader" className="@max-md/consumption:hidden">{tr('consumption.col.state')}</span>
            <span role="columnheader" className="@max-xl/consumption:hidden">{tr('consumption.col.time')}</span>
            <span role="columnheader" className="text-right" title={tr('consumption.cpuTitle')}>{tr('consumption.cpu')}</span>
            <span role="columnheader" className="text-right @max-md/consumption:hidden">{tr('consumption.memory')}</span>
            <span role="columnheader" className="text-right @max-xl/consumption:hidden" title={tr('consumption.quotaTitle')}>{tr('consumption.col.quota')}</span>
          </div>
          {rows.map((row) => {
            const id = row.node.id;
            const target = asking === id ? stopTarget(row.node) : null;
            return [
              <Row key={id} row={row} active={id === active} branch={session !== null} subject={subjectOf(row.node)} onToggle={(x) => dispatch({ type: 'toggle', id: x })} onFocus={setChosen} onAsk={setAsking} />,
              target && <StopConfirm key={`${id}:stop`} target={target} title={treeTitle(tr, row)} onClose={() => { setAsking(null); focusRow(id); }} />,
            ];
          })}
        </div>
      )}
      {memoryOver !== null && <div className={`border-t border-app-border-subtle px-3 py-1.5 text-mini ${QUIET}`} data-testid="consumption-memory-over">{tr('consumption.memoryOver', { n: formatMem(memoryOver) })}</div>}
    </section>
  );
}
