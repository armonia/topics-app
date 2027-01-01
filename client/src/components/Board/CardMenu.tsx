import '../../lib/i18n-browser-tab-words';
import '../../lib/i18n-board-words';
import { AlarmClock, ArchiveRestore, ArrowRightLeft, Check, ClipboardList, Copy, Flag, GitMerge, Link as LinkIcon, MessageSquare, Pencil, Square, Trash2, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { STATUS_LABEL, TASK_STATUSES, boardApi, isAgentWorking, type BoardTask, type LandingTicket, type TaskStatus, type UpdateTaskBody } from '../../lib/board';
import { manualStatusTarget } from '../../lib/boardOrder';
import { copyText } from '../../lib/clipboard';
import { buildTaskLink } from '../../lib/openTaskLink';
import { POPOVER_DIVIDER, POPOVER_ITEM, POPOVER_ITEM_DANGER } from '../../lib/popoverStyles';
import { STATUS_INK } from '../../lib/statusVisual';
import { canOpenTaskSession, shouldExplainMissingSession, type TaskSessionState } from '../../lib/taskSession';
import { useConfirm } from '../../hooks/useConfirm';
import { useLongPress, openContextMenuAt } from '../../hooks/useLongPress';
import { useMobile } from '../../hooks/useMobile';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { ContextMenuPortal } from '../Shared/ContextMenuPortal';
import { useToast } from '../Shared/Toast';
import type { ObjectMenuTarget } from '../Shared/ObjectMenu';
import { SubmenuItem } from '../Shared/SubmenuItem';
import { StatusIcon } from './atoms';
import { SessionPeek } from './SessionPeek';
import { ChoiceIcon } from './TaskChoiceRow';
import { useTaskChoiceRunner } from './useTaskChoiceRunner';
import { reviewDecisions, type TaskChoice } from './taskChoices';
import { taskActionErrorMessage } from './taskActionError';
import { taskActionWord, type TaskActionId } from './taskActionWords';
import { PRIORITY_DOT, priorityLabel, PRIORITY_ORDER, type LiveUsage, type OpenTask } from './constants';
import { taskCopyText } from './format';
import '../../lib/i18n-card-words';
import { landingChoices } from './landingChoices';

/** Where the right-click menu opens; `includePeek` adds the session preview (touch long press). */
export type CardMenuAnchor = { x: number; y: number; includePeek?: boolean };
/** The snooze form: where it opens and the `datetime-local` value being picked. */
export type CardSnoozeDraft = { x: number; y: number; value: string };

/** Tomorrow at 9, in the `datetime-local` format. */
function defaultSnoozeValue(): string {
  const d = new Date(Date.now() + 24 * 3600 * 1000);
  d.setHours(9, 0, 0, 0);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A row that opens a level: the same gap and glyph colour as the plain rows around it. */
const LEVEL_ROW = 'gap-2! [&>svg]:text-app-text-secondary';

export interface ReviewMenuRows {
  /** «Approve» and «Correct» are buttons on the card: the menu holds the other exits only. */
  onFace: boolean;
  /** «Approve» too: a card asking «which one?» has only «Correct» on it. */
  approveOnFace: boolean;
  /** Opens the card's own field. */
  onCorrect: () => void;
  onLanding: (ticket: LandingTicket) => void;
}

export interface CardMenuProps {
  task: BoardTask;
  live?: LiveUsage;
  archived?: boolean;
  sessionState: TaskSessionState;
  menu: CardMenuAnchor | null;
  setMenu: (menu: CardMenuAnchor | null) => void;
  snoozeDraft: CardSnoozeDraft | null;
  setSnoozeDraft: (draft: CardSnoozeDraft | null) => void;
  onOpen: OpenTask;
  onOpenTopic?: (topicId: string) => void;
  onRefetch: () => void;
  /** The card that asks: its decisions are here when they are not buttons on it. Absent in the views that draw no question. */
  review?: ReviewMenuRows;
  /** The refusal of the last action, `null` when one lands: the card says it on itself. */
  onError: (message: string | null) => void;
}

/**
 * A TASK'S RIGHT-CLICK MENU: one list of rows with their actions, whatever draws the task (a card, a row of the table).
 * The views used to hold two lists, and the one of the table had lost «Snooze» and «Archive». Mounted only while the
 * menu or its snooze form is open.
 */
export function CardMenu({ task, live, archived = false, sessionState, menu, setMenu, snoozeDraft, setSnoozeDraft, onOpen, onOpenTopic, onRefetch, onError, review }: CardMenuProps) {
  const tr = useT();
  const toast = useToast();
  const confirm = useConfirm();
  // The same words as the card's button row and the drawer, from the same table.
  const stopWord = taskActionWord('stop', tr);
  const dropWord = taskActionWord('drop', tr);
  const restoreWord = taskActionWord('restore', tr);
  const canOpenSession = !!onOpenTopic && canOpenTaskSession(sessionState);
  // Only when there really is a turn to cut: on a still card the row would be a button that answers 409.
  const { run: runChoice } = useTaskChoiceRunner(task, {
    onDone: () => { onError(null); onRefetch(); }, onError: (message) => onError(taskActionErrorMessage(message, tr)), onLanding: review?.onLanding,
  });
  const decisions = review ? reviewDecisions(task, tr) : null;
  const agentBusy = task.status !== 'review' && isAgentWorking(task.dispatchState);

  // «Copy» wants the WHOLE description, which the list does not carry. Read when the menu opens, not at the click:
  // WebKit drops the clipboard permission across an `await`.
  const partial = task.description === null && !!task.descriptionPreview;
  const [description, setDescription] = useState<string | null | undefined>(partial ? undefined : task.description);
  useEffect(() => {
    if (!partial) return;
    let alive = true;
    boardApi.get(task.projectId, task.id).then(({ task: full }) => { if (alive) setDescription(full.description); }).catch(() => {});
    return () => { alive = false; };
  }, [partial, task.projectId, task.id]);
  const copy = async (text: string | null, done: string) => {
    if (text !== null && await copyText(text)) toast.success(done);
    else toast.error(tr('browser.menu.copyFailed'));
  };

  const act = async (action: () => Promise<unknown>, name: string) => {
    onError(null);
    try { await action(); onRefetch(); }
    catch (e) { onError(taskActionErrorMessage(e, tr, tr('board.card.actionFailed', { action: name }))); }
  };
  const named = (id: TaskActionId) => taskActionWord(id, tr).label;
  const patch = (body: UpdateTaskBody, name: string) => act(() => boardApi.update(task.projectId, task.id, body), name);
  // The same rule as the drawer's status menu: «In progress» has no queue, so a still card goes to Todo, and it is said.
  const moveTo = (status: TaskStatus) => {
    const aim = manualStatusTarget(status, task);
    if (aim.redirectedFrom) toast.info(tr('board.drop.inProgressRedirected'));
    if (aim.status !== task.status) void patch({ status: aim.status }, tr('board.card.moveTo'));
  };
  const snooze = (at: string) => {
    setSnoozeDraft(null);
    void patch({ status: 'backlog', wakeAt: new Date(at).toISOString() }, tr('board.task.snooze'));
  };
  const archive = async () => {
    // Archiving a task whose agent is at work cuts the turn, and a turn does not come back: asked only then.
    if (isAgentWorking(task.dispatchState) && !await confirm({
      title: tr('board.card.archiveRunning'),
      confirmLabel: tr('board.card.archiveRunningConfirm'),
      irreversible: true,
      body: <p>{tr('board.card.archiveRunningBody')}</p>,
    })) return;
    await act(() => boardApi.archive(task.projectId, task.id), named('drop'));
  };

  const row = (icon: ReactNode, label: string, run: () => void, more: { title?: string; danger?: boolean; checked?: boolean; testId?: string } = {}) => (
    <button
      role={more.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={more.checked} title={more.title} data-testid={more.testId}
      onClick={(e) => { e.stopPropagation(); setMenu(null); run(); }}
      className={more.danger ? POPOVER_ITEM_DANGER : POPOVER_ITEM}
    >{icon} {more.checked === undefined ? label : <span className="min-w-0 flex-1">{label}</span>}{more.checked && <Check className="h-3 w-3 shrink-0 text-emerald-400" />}</button>
  );
  const GLYPH = 'h-3.5 w-3.5 text-app-text-secondary';
  const choiceRow = (c: TaskChoice) => (
    <span key={c.id} className="contents">{row(<ChoiceIcon id={c.id} className={GLYPH} />, c.label, () => void runChoice(c), { title: c.title, testId: `task-choice-${c.id}` })}</span>
  );
  return (
    <>
      {menu && (
        <ContextMenuPortal open contain x={menu.x} y={menu.y} onClose={() => setMenu(null)} testId="card-menu" ariaLabel={task.text}>
          {menu.includePeek && task.assignedTopicId && <SessionPeek taskId={task.id} open live={live} />}
          {/* "Open" alone did not say WHICH of the two surfaces: this is the card, the next one is the session. */}
          {row(<ClipboardList className={GLYPH} />, tr('board.task.openCard'), () => onOpen(task.id), { title: tr('board.task.openCardTitle') })}
          {canOpenSession && row(<MessageSquare className={GLYPH} />, tr('board.task.openSession'), () => onOpenTopic!(task.assignedTopicId!), { title: tr('board.task.openSessionTitle') })}
          {shouldExplainMissingSession(sessionState) && (
            <span className={`${POPOVER_ITEM} cursor-default text-app-text-faint`} title={tr('board.task.sessionGoneTitle')}><MessageSquare className="h-3.5 w-3.5" /> {tr('board.task.sessionGone')}</span>
          )}
          {review && decisions && (
            <>
              <div className={POPOVER_DIVIDER} />
              {!review.approveOnFace && decisions.approve && choiceRow(decisions.approve)}
              {!review.onFace && row(<Pencil className={GLYPH} />, tr('board.review.sendBack'), review.onCorrect, { testId: 'review-correct' })}
              {decisions.others.map(choiceRow)}
              <div className={POPOVER_DIVIDER} />
            </>
          )}
          {row(<Copy className={GLYPH} />, tr('board.card.copyTask'), () => void copy(description === undefined ? null : taskCopyText({ text: task.text, description }), tr('board.task.copyTextDone')))}
          {row(<LinkIcon className={GLYPH} />, tr('board.task.copyLink'), () => void copy(buildTaskLink(task.id, task.text), tr('objectMenu.copied')))}
          {!archived && (
            <>
              <div className={POPOVER_DIVIDER} />
              <SubmenuItem label={tr('board.card.moveTo')} icon={ArrowRightLeft} testId="card-menu-move" rowClassName={LEVEL_ROW}>
                {TASK_STATUSES.map((s) => <span key={s} className="contents">{row(<StatusIcon status={s} />, STATUS_LABEL[s], () => moveTo(s), { checked: s === task.status, testId: `card-menu-move-${s}` })}</span>)}
              </SubmenuItem>
              {task.status !== 'done' && (
                <SubmenuItem label={tr('board.landing.menu')} icon={GitMerge} testId="card-menu-landing" rowClassName={LEVEL_ROW}>
                  {landingChoices(task, tr).map((c) => <span key={c.value} className="contents">{row(null, c.label, () => void patch({ autoMergeIntent: c.value }, tr('board.landing.menu')), { checked: c.checked, testId: `card-menu-landing-${c.value}` })}</span>)}
                </SubmenuItem>
              )}
              <SubmenuItem label={tr('board.task.priority')} icon={Flag} testId="card-menu-priority" rowClassName={LEVEL_ROW}>
                {PRIORITY_ORDER.map((p) => <span key={p} className="contents">{row(<span className={`h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_DOT[p]}`} />, priorityLabel(tr, p)!, () => { if (p !== task.priority) void patch({ priority: p }, tr('board.task.priority')); }, { checked: p === task.priority, testId: `card-menu-priority-${p}` })}</span>)}
              </SubmenuItem>
              {task.status !== 'done' && row(<AlarmClock className={GLYPH} />, tr('board.task.snooze'), () => setSnoozeDraft({ x: menu.x, y: menu.y, value: defaultSnoozeValue() }), { title: tr('board.task.snoozeTitle') })}
              {task.status !== 'done' && task.wakeAt && row(<X className={GLYPH} />, tr('board.task.snoozeCancel'), () => void patch({ wakeAt: null }, tr('board.task.snooze')))}
            </>
          )}
          <div className={POPOVER_DIVIDER} />
          {/* It parks the card, it does not throw it away: for whoever only wants to see where the turn was going. */}
          {agentBusy && row(<Square className={`h-3.5 w-3.5 fill-current ${STATUS_INK.danger}`} />, stopWord.label, () => void act(() => boardApi.stop(task.projectId, task.id), named('stop')), { title: stopWord.title })}
          {archived
            ? row(<ArchiveRestore className={GLYPH} />, restoreWord.label, () => void act(() => boardApi.restore(task.projectId, task.id), named('restore')), { title: restoreWord.title })
            : row(<Trash2 className="h-3.5 w-3.5" />, dropWord.label, () => void archive(), { title: dropWord.title, danger: true })}
        </ContextMenuPortal>
      )}
      {snoozeDraft && (
        <ContextMenuPortal open x={snoozeDraft.x} y={snoozeDraft.y} onClose={() => setSnoozeDraft(null)}>
          <form
            className="flex flex-col gap-2 p-2"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => { e.preventDefault(); snooze(snoozeDraft.value); }}
          >
            <TextField
              type="datetime-local"
              label={tr('board.task.snoozePrompt')}
              autoFocus
              value={snoozeDraft.value}
              onChange={(value) => setSnoozeDraft({ ...snoozeDraft, value })}
              onEnter={() => { if (snoozeDraft.value) snooze(snoozeDraft.value); }}
            />
            <Button variant="primary" onClick={snoozeDraft.value ? () => snooze(snoozeDraft.value) : false}>
              {tr('board.task.snooze')}
            </Button>
          </form>
        </ContextMenuPortal>
      )}
    </>
  );
}

/**
 * The same menu for a task drawn as a row: right button, or a held finger. `menuTarget` is what the row spreads
 * (the name is what the context-menu rail reads, as in `WithObjectMenu`).
 */
export function WithCardMenu({ children, ...props }: Omit<CardMenuProps, 'menu' | 'setMenu' | 'snoozeDraft' | 'setSnoozeDraft'> & { children: (menuTarget: ObjectMenuTarget) => ReactNode }) {
  const [menu, setMenu] = useState<CardMenuAnchor | null>(null);
  const [snoozeDraft, setSnoozeDraft] = useState<CardSnoozeDraft | null>(null);
  const { isTouch } = useMobile();
  const press = useLongPress(openContextMenuAt, { enabled: isTouch });
  const menuTarget: ObjectMenuTarget = {
    ...press.handlers,
    onContextMenu: (e) => {
      // A portal bubbles to its React parent: a right-click inside the menu is not one on the row.
      if (!e.currentTarget.contains(e.target as Node)) return;
      e.preventDefault();
      e.stopPropagation();
      setMenu({ x: e.clientX, y: e.clientY });
    },
    onClickCapture: (e) => { if (press.consumeClick()) { e.preventDefault(); e.stopPropagation(); } },
    'data-object-menu': menu ? 'open' : 'closed',
    ...(press.pressed ? { 'data-pressing': true as const } : {}),
  };
  return <>
    {children(menuTarget)}
    {(menu || snoozeDraft) && <CardMenu {...props} menu={menu} setMenu={setMenu} snoozeDraft={snoozeDraft} setSnoozeDraft={setSnoozeDraft} />}
  </>;
}
