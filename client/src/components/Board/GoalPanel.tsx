/**
 * The right panel of one goal: its groups (the areas) with their cards, what
 * waits for the person, what needs tidying up and the last 14 days. Everything
 * is edited here: name, groups, cards (drag, or the «Move» menu from the
 * keyboard). Same slot and same sheet as the task drawer.
 */
import '../../lib/i18n-board-words';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, CircleCheck, Maximize2, Minimize2, MoveRight, Pencil, Plus, RotateCcw, Target, Trash2, Unlink, Wrench, X } from 'lucide-react';
import type { PlanCard, PlanSignal, PlanTree } from '../../../../shared/plan';
import { useLocale, useT } from '../../hooks/useT';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { useConfirm } from '../../hooks/useConfirm';
import { stripMarkdown } from '../../lib/stripMarkdown';
import { Menu } from '../Shared/Menu';
import { SuggestField } from '../Shared/SuggestField';
import { Button, RowButton } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { Select } from '../Shared/Select';
import { StatusIcon } from './atoms';
import type { OpenTask } from './constants';
import { GoalBrake, GoalDateLine, GoalProgress } from './goalBits';
import { GoalConversation, type MessageSubscribe } from './GoalConversation';
import { moveDraft } from './goalDrafts';
import { cardWaitLine } from '../../lib/card-chain';
import { reviewPlaceText } from '../../lib/reviewPlace';
import { goalCounts, goalKey, goalState, groupCounts, personQuestion, waitsOnMachine, type Goal, type GoalForecast, type GoalGroup } from './goals';
import type { GoalActions } from './useGoals';
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import type { BoardTask } from '../../lib/board';
import { goalDossier } from './goalDossier';
import { GoalBriefSection, GoalEvidenceSection, GoalHistorySection, GoalWorkingSection } from './GoalSections';
import { useGoalBrief } from './useGoalBrief';

const SECTION = 'border-b border-app-border px-3 py-2.5';
const HEADING = 'text-mini font-semibold uppercase tracking-wide text-app-text-muted';
// A long waiting list would push the groups out of sight: the rest is one click away.
const WAITING_PREVIEW = 5;
const DRAG_TYPE = 'application/x-topics-goal-card';
const GROUP_DRAG_TYPE = 'application/x-topics-goal-group';
// A glyph-only action of a row: a square over the primitive's padding, 44px under a finger.
const ICON_BUTTON = 'w-7 px-0! coarse:h-11 coarse:w-11';
// Row actions show on hover and focus; a touch screen has neither, so there they always show.
const ROW_ACTIONS = 'hidden shrink-0 items-center group-focus-within:flex group-hover:flex coarse:flex';
const INPUT = 'min-w-0 flex-1 coarse:min-h-11';
const PRIMARY = 'coarse:min-h-11';
const QUIET = 'coarse:min-h-11';
const SHEET = 'under-chrome-aside pane-frost pane-sheet outline-none flex flex-col border-app-border absolute inset-0 z-40 w-full pb-(--mobile-band-own-h) lg:relative lg:inset-auto lg:z-auto lg:shrink-0 lg:border-l';
// The two widths of the task drawer, and its own switch: a version opens as wide as the last card did.
const NARROW = 'lg:w-96 lg:max-w-3/4';
const WIDE = 'lg:w-18/25 lg:max-w-5xl lg:shadow-2xl';
const WIDE_KEY = 'board:taskDetailWide';

export function Sheet({ label, hidden, wide = false, onClose, children }: { label: string; hidden?: boolean; wide?: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!hidden) ref.current?.focus(); }, [hidden]);
  return (
    <div
      ref={ref} tabIndex={-1} role="region" aria-label={label} data-testid="goal-panel"
      className={`${SHEET} ${wide ? WIDE : NARROW} ${hidden ? '!hidden' : ''}`}
      onKeyDown={(e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); onClose(); } }}
    >{children}</div>
  );
}

function CloseButton({ onClose }: { onClose: () => void }) {
  const tr = useT();
  return <Button variant="ghost" testId="goal-close" className={ICON_BUTTON} label={tr('board.goal.close')} title={tr('board.goal.close')} onClick={onClose}><X className="h-4 w-4" aria-hidden="true" /></Button>;
}

/** A field with its button: Enter saves, Escape leaves. */
function NameForm({ label, initial = '', submit, onSubmit, onCancel, suggestions }: {
  label: string; initial?: string; submit: string;
  onSubmit: (value: string) => void; onCancel: () => void; suggestions?: string[];
}) {
  const tr = useT();
  const [value, setValue] = useState(initial);
  const save = () => { if (value.trim()) onSubmit(value.trim()); };
  return (
    <div
      className="flex flex-wrap items-center gap-1.5"
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); } }}
    >
      {suggestions
        ? <SuggestField autoFocus ariaLabel={label} placeholder={label} value={value} onChange={setValue} onEnter={save} suggestions={suggestions} className={INPUT} />
        : <TextField autoFocus ariaLabel={label} placeholder={label} value={value} onChange={setValue} onEnter={save} className={INPUT} />}
      <Button variant="primary" size="compact" className={PRIMARY} onClick={value.trim() ? save : false}>{submit}</Button>
      <Button variant="ghost" size="compact" className={QUIET} onClick={onCancel}>{tr('board.goal.cancel')}</Button>
    </div>
  );
}

/** A «…» style button opening a short list of choices. */
function PickMenu<T>({ label, icon, items, itemLabel, onPick }: {
  label: string; icon: ReactNode; items: T[]; itemLabel: (item: T) => string; onPick: (item: T) => void;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  return <>
    <Button variant="ghost" buttonRef={anchor} className={ICON_BUTTON} label={label} title={label} hasPopup="menu" expanded={open} onClick={() => setOpen((v) => !v)}>{icon}</Button>
    <Menu open={open} anchorRef={anchor} onClose={() => setOpen(false)} align="right" width="list" ariaLabel={label}>
      <div className="max-h-72 overflow-y-auto py-1">
        {items.length === 0 && <p className="px-3 py-1.5 text-compact text-app-text-secondary">{tr('board.goal.nothingToPick')}</p>}
        {items.map((item, i) => (
          <RowButton key={i} role="menuitem" className="block break-words px-3 py-1.5 text-compact text-app-text" onClick={() => { setOpen(false); onPick(item); }}>{itemLabel(item)}</RowButton>
        ))}
      </div>
    </Menu>
  </>;
}

/** The form that starts a goal: its name, its first group, and the project when the board shows them all. */
export function NewGoalPanel({ tree, projectId, actions, hidden, onClose, onCreated }: {
  tree: PlanTree | null; projectId: string | undefined; actions: GoalActions; hidden?: boolean;
  onClose: () => void; onCreated: (key: string) => void;
}) {
  const tr = useT();
  const projects = tree?.projects ?? [];
  const [picked, setPicked] = useState('');
  const project = projectId ?? (picked || projects[0]?.projectId || '');
  const areas = projects.find((p) => p.projectId === project)?.areas.map((a) => a.name) ?? [];
  const [title, setTitle] = useState('');
  const [group, setGroup] = useState('');
  const [failed, setFailed] = useState(false);
  const ready = !!project && !!title.trim();
  const create = async () => {
    if (!ready) return;
    try {
      await actions.create(project, title.trim(), group.trim() || tr('board.goal.defaultGroup'));
      onCreated(goalKey(project, title));
    } catch { setFailed(true); }
  };
  return (
    <Sheet label={tr('board.goal.new')} hidden={hidden} onClose={onClose}>
      <div className="flex shrink-0 items-center gap-2 border-b border-app-border px-3 py-2">
        <h2 className="min-w-0 flex-1 text-title font-semibold text-app-text">{tr('board.goal.new')}</h2>
        <CloseButton onClose={onClose} />
      </div>
      <div className="flex flex-col items-start gap-3 overflow-y-auto p-3">
        {!projectId && (
          <div className="flex w-full flex-col gap-1 text-compact text-app-text-secondary">{tr('board.goal.project')}
            <Select<string>
              testId="goal-new-project" ariaLabel={tr('board.goal.project')} value={project} onChange={setPicked}
              options={projects.map((p) => ({ value: p.projectId, label: p.name }))} className={`${INPUT} rounded-lg border border-app-border-input bg-surface px-2.5 py-1 text-compact text-app-text`}
            />
          </div>
        )}
        <TextField autoFocus label={tr('board.goal.name')} value={title} onChange={setTitle} onEnter={create} testId="goal-new-name" className="w-full" />
        <SuggestField label={tr('board.goal.firstGroup')} value={group} onChange={setGroup} onEnter={create} placeholder={tr('board.goal.defaultGroup')} suggestions={areas} testId="goal-new-group" className="w-full" />
        {failed && <p role="alert" className="text-compact text-rose-800 dark:text-rose-300">{tr('board.goal.writeFailed')}</p>}
        <Button variant="primary" className={PRIMARY} onClick={ready ? create : false} testId="goal-new-create">{tr('board.goal.create')}</Button>
      </div>
    </Sheet>
  );
}

const SIGNAL_WORD: Record<PlanSignal, string> = {
  duplicate: 'board.goal.signal.duplicate',
  delivered_but_open: 'board.goal.signal.reopened',
  no_owner: 'board.goal.signal.noOwner',
  stale: 'board.goal.signal.stale',
};

function Trend({ label, values, format: word }: { label: string; values: (number | null)[]; format: (v: number) => string }) {
  const top = Math.max(...values.map((v) => v ?? 0), 0);
  const format = (v: number | null | undefined) => (v == null ? '-' : word(v));
  const last = [...values].reverse().find((v) => v != null);
  return (
    <div role="img" aria-label={`${label}: ${values.map(format).join(', ')}`}>
      <p className="flex justify-between text-compact text-app-text-secondary"><span>{label}</span><span className="text-app-text">{format(last)}</span></p>
      <div className="mt-1 flex h-8 items-end gap-0.5">
        {values.map((v, i) => <span key={i} className="flex-1 rounded-sm bg-sky-600/60 dark:bg-sky-400/60" style={{ height: `${top && v ? Math.max(4, (v / top) * 100) : 4}%` }} />)}
      </div>
    </div>
  );
}

export function GoalPanel({ goal, versions, tasksById, forecast, tree, actions, hidden, onClose, onOpenTask, onRenamed, onRetry, onMessage }: {
  onMessage?: MessageSubscribe;
  goal: Goal; forecast: GoalForecast | null | undefined; tree: PlanTree | null; actions: GoalActions; hidden?: boolean;
  /** Every version of the board: a card moves to another open one of its project. */
  versions: readonly Goal[];
  /** The cards the board holds, done ones included: what is at work, the evidence and the history are read from them. */
  tasksById: ReadonlyMap<string, BoardTask>;
  onClose: () => void; onOpenTask: OpenTask; onRenamed: (key: string) => void; onRetry: () => void;
}) {
  const tr = useT();
  const locale = useLocale();
  const confirm = useConfirm();
  const [naming, setNaming] = useState<'goal' | 'group' | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [dropOn, setDropOn] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [allWaiting, setAllWaiting] = useState(false);
  const [wide, setWide] = useState(() => { try { return localStorage.getItem(WIDE_KEY) === '1'; } catch { return false; } });
  const toggleWide = () => setWide((w) => {
    try { localStorage.setItem(WIDE_KEY, w ? '0' : '1'); } catch { /* private mode */ }
    return !w;
  });
  // The scale's `xl`: under it two columns are too narrow to read.
  const large = useMediaQuery('(min-width: 80rem)');
  const brief = useGoalBrief(goal);
  const dossier = useMemo(() => goalDossier(goal, tasksById), [goal, tasksById]);
  const state = goalState(goal, forecast);
  const project = tree?.projects.find((p) => p.projectId === goal.projectId);
  const loose = (project?.unplaced.tasks ?? []).filter((c) => c.status !== 'done');
  const otherAreas = (project?.areas ?? []).map((a) => a.name).filter((n) => !goal.groups.some((g) => g.areaName === n));
  // The group of the cards with no area is not a place of the plan: it cannot be moved, filled or removed.
  const areas = goal.groups.filter((g) => g.milestoneId !== null);
  const groupName = (g: GoalGroup) => (g.milestoneId === null ? tr('board.goal.noArea') : g.areaName);
  const trends = forecast?.trends;
  const elsewhere = versions.filter((v) => !v.closed && v.projectId === goal.projectId && v.key !== goal.key);
  const whyStill = (t: Goal['technical'][number]) => (t.reviewPlace?.section === 'moving' ? reviewPlaceText(t.reviewPlace, tr)
    : t.waitsOn ? cardWaitLine(t.waitsOn, tr, locale) : t.waitOnPerson?.detail ?? '');

  const run = async (write: Promise<unknown>) => {
    setFailed(false);
    try { await write; } catch { setFailed(true); }
  };
  const toggle = (id: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const cardRow = (card: PlanCard, group: GoalGroup | null, note?: string) => (
    <li
      key={card.id} data-testid="goal-row" data-task-id={card.id}
      draggable={!!group} onDragStart={(e) => e.dataTransfer.setData(DRAG_TYPE, card.id)}
      className="group flex items-start gap-1 rounded-sm hover:bg-app-hover"
    >
      <RowButton className="flex min-w-0 flex-1 items-start gap-2 px-2 py-1.5" onClick={() => onOpenTask(card.id)}>
        <StatusIcon status={card.status} className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 flex-1 break-words text-body-lg leading-5 text-app-text">
          {card.text}
          {note && <span title={stripMarkdown(note)} className="mt-0.5 line-clamp-2 text-compact text-app-text-secondary">{stripMarkdown(note)}</span>}
        </span>
      </RowButton>
      {group && (
        <span className={ROW_ACTIONS}>
          {areas.some((g) => g !== group) && (
            <PickMenu
              label={tr('board.goal.moveTo')} icon={<MoveRight className="h-3.5 w-3.5" aria-hidden="true" />}
              items={areas.filter((g) => g !== group)} itemLabel={(g) => g.areaName}
              onPick={(g) => void run(actions.link(card.id, g.milestoneId!))}
            />
          )}
          {elsewhere.length > 0 && (
            <PickMenu
              label={tr('board.goal.moveToVersion')} icon={<Target className="h-3.5 w-3.5" aria-hidden="true" />}
              items={elsewhere} itemLabel={(v) => v.title}
              onPick={(v) => void run(actions.moveToGoal(card.id, group.areaName || tr('board.goal.defaultGroup'), v))}
            />
          )}
          <Button variant="ghost" className={ICON_BUTTON} label={tr('board.goal.removeCard')} title={tr('board.goal.removeCard')} onClick={() => void run(actions.unlink(card.id))}>
            <Unlink className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </span>
      )}
    </li>
  );

  const summary = <>
        <div className={`${SECTION} pt-0.5`}>
          <GoalProgress counts={goalCounts(forecast)} />
          <p className="mt-2 text-body-lg leading-5"><GoalDateLine state={state} locale={locale} /></p>
          {forecast?.brake && state.kind !== 'finished' && <GoalBrake label={forecast.brake.label} className="block text-compact text-app-text" />}
          {state.kind === 'failed' && (
            <Button variant="outline" size="compact" icon={RotateCcw} testId="goal-retry" className={`${QUIET} mt-1`} onClick={onRetry}>{tr('board.goal.retry')}</Button>
          )}
          {failed && <p role="alert" className="mt-2 text-compact text-rose-800 dark:text-rose-300">{tr('board.goal.writeFailed')}</p>}
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <div data-testid="goal-date" className="w-44">
              <TextField
                type="date" label={tr('board.goal.date')} value={goal.targetDate ?? ''} lang={locale.startsWith('it') ? 'it' : 'en'}
                onChange={(v) => { if (v !== (goal.targetDate ?? '')) void run(actions.setDate(goal, v || null)); }}
              />
            </div>
            {goal.closed ? (
              <Button variant="outline" size="compact" icon={RotateCcw} testId="goal-reopen" className={QUIET} onClick={() => void run(actions.setClosed(goal, false))}>{tr('board.goal.reopen')}</Button>
            ) : (
              <Button
                variant="outline" size="compact" icon={CircleCheck} testId="goal-close-version" className={QUIET}
                onClick={async () => {
                  const open = goal.total - goal.done;
                  if (open > 0 && !await confirm({ title: tr('board.goal.closeVersion'), body: tr('board.goal.closeVersionBody', { name: goal.title, count: open }), confirmLabel: tr('board.goal.closeVersion'), irreversible: false })) return;
                  await run(actions.setClosed(goal, true));
                }}
              >{tr('board.goal.closeVersion')}</Button>
            )}
          </div>
          {goal.closed && <p data-testid="goal-closed" className="mt-2 text-compact text-app-text-secondary">{tr('board.goal.closed')}</p>}
        </div>

        {goal.waiting.length > 0 && (
          <section className={SECTION} aria-label={tr('board.goal.waitingTitle')}>
            <h3 className={HEADING}>{tr('board.goal.waitingTitle')} · {goal.waiting.length}</h3>
            <ul className="-mx-2 mt-1">
              {(allWaiting ? goal.waiting : goal.waiting.slice(0, WAITING_PREVIEW)).map((t) => cardRow({
                id: t.id, text: t.text, status: t.status, stage: null, dispatchState: null, projectId: t.projectId,
                assignedTopicId: null, originTopicId: null, updatedAt: '', signals: [], sources: [],
              }, null, personQuestion(t)))}
            </ul>
            {!allWaiting && goal.waiting.length > WAITING_PREVIEW && (
              <Button variant="ghost" size="compact" testId="goal-all-waiting" className={QUIET} onClick={() => setAllWaiting(true)}>
                {tr('board.goal.showAllWaiting', { count: goal.waiting.length })}
              </Button>
            )}
          </section>
        )}

        <GoalBriefSection brief={brief} />
        {goal.technical.length > 0 && (
          <section className={SECTION} aria-label={tr('board.goal.technicalTitle')} data-testid="goal-technical-list">
            <h3 className={`${HEADING} flex items-center gap-1`}>
              <Wrench className="h-3 w-3 shrink-0" aria-hidden="true" />{tr('board.goal.technicalTitle')} · {goal.technical.length}
            </h3>
            <ul className="-mx-2 mt-1">
              {goal.technical.filter(waitsOnMachine).map((t) => cardRow({
                id: t.id, text: t.text, status: t.status, stage: null, dispatchState: null, projectId: t.projectId,
                assignedTopicId: null, originTopicId: null, updatedAt: '', signals: [], sources: [],
              }, null, whyStill(t)))}
            </ul>
          </section>
        )}
  </>;
  const working = <GoalWorkingSection working={dossier.working} onOpenTask={onOpenTask} />;
  const groupList = <>
        <section className={SECTION} aria-label={tr('board.goal.groups')}>
          <h3 className={HEADING}>{tr('board.goal.groups')}</h3>
          <ul className="mt-1 space-y-1">
            {goal.groups.map((group) => {
              const id = group.milestoneId ?? '';
              const index = areas.indexOf(group);
              const placed = index >= 0;
              const expanded = open.has(id);
              const counts = groupCounts(group, forecast);
              return (
                <li
                  key={id} data-testid="goal-group"
                  className={`rounded-sm border ${dropOn === id ? 'border-sky-500' : 'border-app-border'}`}
                  onDragOver={(e) => { if (placed && (e.dataTransfer.types.includes(DRAG_TYPE) || e.dataTransfer.types.includes(GROUP_DRAG_TYPE))) { e.preventDefault(); setDropOn(id); } }}
                  onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropOn(null); }}
                  onDrop={(e) => {
                    const dropped = e.dataTransfer.getData(DRAG_TYPE);
                    setDropOn(null);
                    if (!placed) return;
                    const moved = areas.find((g) => g.milestoneId === e.dataTransfer.getData(GROUP_DRAG_TYPE));
                    if (moved && moved !== group) {
                      e.preventDefault();
                      const order = areas.filter((g) => g !== moved);
                      order.splice(index, 0, moved);
                      void run(actions.reorderAreas(order));
                    }
                    if (dropped && !group.cards.some((c) => c.id === dropped)) { e.preventDefault(); void run(actions.link(dropped, group.milestoneId!)); }
                  }}
                >
                  <div
                    className="group flex items-center gap-1 pr-1" draggable={placed && areas.length > 1}
                    onDragStart={(e) => e.dataTransfer.setData(GROUP_DRAG_TYPE, id)}
                  >
                    <RowButton aria-expanded={expanded} onClick={() => toggle(id)} className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5">
                      <FoldArrow open={expanded} className="text-app-text-secondary" />
                      <span className="min-w-0 flex-1 break-words text-body-lg text-app-text">{groupName(group)}</span>
                      {counts && <span className="shrink-0 text-compact text-app-text-secondary">{tr('board.goal.shortOf', counts)}</span>}
                    </RowButton>
                    {placed && <span className={ROW_ACTIONS}>
                      {areas.length > 1 && <>
                        <Button variant="ghost" className={ICON_BUTTON} label={tr('board.goal.moveUp')} title={tr('board.goal.moveUp')} onClick={index === 0 ? false : () => void run(actions.swapAreas(group, areas[index - 1]!))}>
                          <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                        <Button variant="ghost" className={ICON_BUTTON} label={tr('board.goal.moveDown')} title={tr('board.goal.moveDown')} onClick={index === areas.length - 1 ? false : () => void run(actions.swapAreas(group, areas[index + 1]!))}>
                          <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      </>}
                    <PickMenu
                      label={tr('board.goal.addCard')} icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                      items={loose} itemLabel={(c) => c.text}
                      onPick={(c) => { setOpen((prev) => new Set(prev).add(id)); void run(actions.link(c.id, id)); }}
                    />
                    {areas.length > 1 && (
                      <Button
                        variant="ghost" className={ICON_BUTTON} label={tr('board.goal.removeGroup')} title={tr('board.goal.removeGroup')}
                        onClick={async () => {
                          if (await confirm({ title: tr('board.goal.removeGroup'), body: tr('board.goal.removeGroupBody', { name: group.areaName }), confirmLabel: tr('board.goal.removeGroup'), irreversible: true })) await run(actions.removeGroup(id));
                        }}
                      ><Trash2 className="h-3.5 w-3.5" aria-hidden="true" /></Button>
                    )}
                    </span>}
                  </div>
                  {expanded && (
                    <ul className="border-t border-app-border p-1">
                      {group.cards.length === 0 && <li className="px-2 py-1.5 text-compact text-app-text-secondary">{tr('board.goal.noOpenCards')}</li>}
                      {group.cards.map((c) => cardRow(c, group))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
          <div className="mt-1">
            {naming === 'group' ? (
              <NameForm
                label={tr('board.goal.groupName')} submit={tr('board.goal.add')} suggestions={otherAreas} onCancel={() => setNaming(null)}
                onSubmit={(name) => { setNaming(null); if (!areas.some((g) => g.areaName.toLocaleLowerCase() === name.toLocaleLowerCase())) void run(actions.addGroup(goal, name)); }}
              />
            ) : (
              <Button variant="ghost" size="compact" icon={Plus} testId="goal-add-group" className={QUIET} onClick={() => setNaming('group')}>{tr('board.goal.addGroup')}</Button>
            )}
          </div>
        </section>
  </>;
  const deliveries = <>
        <GoalEvidenceSection evidence={dossier.evidence} onOpenTask={onOpenTask} />
        <GoalHistorySection history={dossier.history} done={dossier.done} onOpenTask={onOpenTask} />
  </>;
  const upkeep = <>
        <section className={SECTION} aria-label={tr('board.goal.tidy')} data-testid="goal-tidy">
          <h3 className={HEADING}>{tr('board.goal.tidy')} · {goal.attention.length}</h3>
          {goal.attention.length === 0
            ? <p className="mt-1 text-compact text-app-text-secondary">{tr('board.goal.tidyNone')}</p>
            : <ul className="mt-1">{goal.attention.map((c) => cardRow(c, null, c.signals.map((s) => tr(SIGNAL_WORD[s])).join(' · ')))}</ul>}
        </section>

        <section aria-label={tr('board.goal.trends')} data-testid="goal-trends" className={`${SECTION} space-y-2`}>
          <h3 className={HEADING}>{tr('board.goal.trends')}</h3>
          {trends ? <>
            <Trend label={tr('board.goal.trend.closed')} values={trends.closedPerDay} format={(v) => String(Math.round(v))} />
            <Trend label={tr('board.goal.trend.life')} values={trends.lifeHours} format={(v) => tr('board.goal.hours', { hours: Math.round(v) })} />
            <Trend label={tr('board.goal.trend.bounce')} values={trends.bounceShare} format={(v) => `${Math.round(v * 100)}%`} />
          </> : <p className="text-compact text-app-text-secondary">{tr('board.goal.trendsLater')}</p>}
        </section>

        <div className={SECTION}>
        <Button
          variant="ghost" size="compact" icon={Trash2} testId="goal-dissolve" className={QUIET}
          onClick={async () => {
            if (!await confirm({ title: tr('board.goal.dissolve'), body: tr('board.goal.dissolveBody', { name: goal.title }), confirmLabel: tr('board.goal.dissolve'), irreversible: true })) return;
            await run(actions.dissolve(goal).then(onClose));
          }}
        >{tr('board.goal.dissolve')}</Button>
        </div>
  </>;

  return (
    <Sheet label={goal.title} hidden={hidden} wide={wide} onClose={onClose}>
      <div className="flex shrink-0 items-start gap-1 border-b border-app-border px-3 py-2">
        {naming === 'goal' ? (
          <div className="min-w-0 flex-1">
            <NameForm
              label={tr('board.goal.name')} initial={goal.title} submit={tr('board.goal.save')} onCancel={() => setNaming(null)}
              onSubmit={(title) => {
                setNaming(null);
                const key = goalKey(goal.projectId, title);
                void run(actions.rename(goal, title).then(() => { moveDraft(goal.key, key); onRenamed(key); }));
              }}
            />
          </div>
        ) : <>
          <h2 className="min-w-0 flex-1 break-words py-0.5 text-title font-semibold leading-snug text-app-text">{goal.title}</h2>
          <Button variant="ghost" testId="goal-rename" className={ICON_BUTTON} label={tr('board.goal.rename')} title={tr('board.goal.rename')} onClick={() => setNaming('goal')}>
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </>}
        <Button
          variant="ghost" testId="goal-wide-toggle" pressed={wide} className={`${ICON_BUTTON} max-lg:hidden`}
          label={tr(wide ? 'task.drawer.narrow' : 'task.drawer.widen')} title={tr(wide ? 'task.drawer.narrow' : 'task.drawer.widen')} onClick={toggleWide}
        >{wide ? <Minimize2 className="h-4 w-4" aria-hidden="true" /> : <Maximize2 className="h-4 w-4" aria-hidden="true" />}</Button>
        <CloseButton onClose={onClose} />
      </div>

      {/* Wide, what it has to reach and its cards on the left, what is going on and what is said on the right, each with its own scroll. */}
      <GoalConversation goal={goal} hidden={hidden} onMessage={onMessage} left={wide && large ? <>{summary}{groupList}{upkeep}</> : undefined}>
        {wide && large ? <>{working}{deliveries}</> : <>{summary}{working}{groupList}{deliveries}{upkeep}</>}
      </GoalConversation>
    </Sheet>
  );
}
