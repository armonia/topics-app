/**
 * The right panel of one goal: its groups (the areas) with their cards, what
 * waits for the person, what needs tidying up and the last 14 days. Everything
 * is edited here: name, groups, cards (drag, or the «Move» menu from the
 * keyboard). Same slot and same sheet as the task drawer.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, MoveRight, Pencil, Plus, RotateCcw, Trash2, Unlink, X } from 'lucide-react';
import type { PlanCard, PlanSignal, PlanTree } from '../../../../shared/plan';
import { useLocale, useT } from '../../hooks/useT';
import { useConfirm } from '../../hooks/useConfirm';
import { stripMarkdown } from '../../lib/stripMarkdown';
import { Menu } from '../Shared/Menu';
import { Select } from '../Shared/Select';
import { StatusIcon } from './atoms';
import type { OpenTask } from './constants';
import { GoalBrake, GoalDateLine, GoalProgress } from './goalBits';
import { goalCounts, goalKey, goalState, groupCounts, type Goal, type GoalForecast, type GoalGroup } from './goals';
import type { GoalActions } from './useGoals';

// A long waiting list would push the groups out of sight: the rest is one click away.
const WAITING_PREVIEW = 5;
const DRAG_TYPE = 'application/x-topics-goal-card';
const GROUP_DRAG_TYPE = 'application/x-topics-goal-group';
const ICON_BUTTON = 'grid h-7 w-7 shrink-0 place-items-center rounded-sm text-app-text-secondary hover:bg-app-hover disabled:opacity-40 coarse:h-11 coarse:w-11';
// Row actions show on hover and focus; a touch screen has neither, so there they always show.
const ROW_ACTIONS = 'hidden shrink-0 items-center group-focus-within:flex group-hover:flex coarse:flex';
const INPUT = 'min-w-0 flex-1 rounded-sm border border-app-border bg-surface px-2.5 py-1.5 text-body-lg leading-5 text-app-text coarse:min-h-11';
const PRIMARY = 'shrink-0 rounded-sm bg-sky-700 px-3 py-1.5 text-compact font-medium text-white hover:bg-sky-800 disabled:opacity-50 coarse:min-h-11';
const QUIET = 'rounded-sm px-2 py-1.5 text-compact text-app-text-secondary hover:bg-app-hover coarse:min-h-11';
const SHEET = 'pane-frost pane-sheet outline-none flex flex-col border-app-border absolute inset-0 z-40 w-full pb-[var(--mobile-band-own-h,0px)] lg:relative lg:inset-auto lg:z-auto lg:w-96 lg:max-w-[75%] lg:shrink-0 lg:border-l';

function Sheet({ label, hidden, onClose, children }: { label: string; hidden?: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!hidden) ref.current?.focus(); }, [hidden]);
  return (
    <div
      ref={ref} tabIndex={-1} role="region" aria-label={label} data-testid="goal-panel"
      className={`${SHEET} ${hidden ? '!hidden' : ''}`}
      onKeyDown={(e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); onClose(); } }}
    >{children}</div>
  );
}

function CloseButton({ onClose }: { onClose: () => void }) {
  const tr = useT();
  return <button type="button" data-testid="goal-close" className={ICON_BUTTON} aria-label={tr('board.goal.close')} title={tr('board.goal.close')} onClick={onClose}><X className="h-4 w-4" aria-hidden="true" /></button>;
}

/** A field with its button: Enter saves, Escape leaves. */
function NameForm({ label, initial = '', submit, onSubmit, onCancel, suggestions }: {
  label: string; initial?: string; submit: string;
  onSubmit: (value: string) => void; onCancel: () => void; suggestions?: string[];
}) {
  const tr = useT();
  const [value, setValue] = useState(initial);
  const listId = `goal-names-${label.replace(/\W+/g, '-')}`;
  return (
    <form
      className="flex flex-wrap items-center gap-1.5"
      onSubmit={(e) => { e.preventDefault(); if (value.trim()) onSubmit(value.trim()); }}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); } }}
    >
      <input autoFocus aria-label={label} placeholder={label} value={value} list={suggestions ? listId : undefined} onChange={(e) => setValue(e.target.value)} className={INPUT} />
      {suggestions && <datalist id={listId}>{suggestions.map((s) => <option key={s} value={s} />)}</datalist>}
      <button type="submit" className={PRIMARY} disabled={!value.trim()}>{submit}</button>
      <button type="button" className={QUIET} onClick={onCancel}>{tr('board.goal.cancel')}</button>
    </form>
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
    <button ref={anchor} type="button" className={ICON_BUTTON} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{icon}</button>
    <Menu open={open} anchorRef={anchor} onClose={() => setOpen(false)} align="right" minWidth={288} maxWidth={288} ariaLabel={label}>
      <div className="max-h-72 overflow-y-auto py-1">
        {items.length === 0 && <p className="px-3 py-1.5 text-compact text-app-text-secondary">{tr('board.goal.nothingToPick')}</p>}
        {items.map((item, i) => (
          <button key={i} type="button" role="menuitem" className="block w-full break-words px-3 py-1.5 text-left text-compact text-app-text hover:bg-app-hover coarse:min-h-11" onClick={() => { setOpen(false); onPick(item); }}>{itemLabel(item)}</button>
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
  return (
    <Sheet label={tr('board.goal.new')} hidden={hidden} onClose={onClose}>
      <div className="flex shrink-0 items-center gap-2 border-b border-app-border px-3 py-2">
        <h2 className="min-w-0 flex-1 text-title font-semibold text-app-text">{tr('board.goal.new')}</h2>
        <CloseButton onClose={onClose} />
      </div>
      <form
        className="flex flex-col gap-3 overflow-y-auto p-3"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!ready) return;
          try {
            await actions.create(project, title.trim(), group.trim() || tr('board.goal.defaultGroup'));
            onCreated(goalKey(project, title));
          } catch { setFailed(true); }
        }}
      >
        {!projectId && (
          <label className="flex flex-col gap-1 text-compact text-app-text-secondary">{tr('board.goal.project')}
            <Select<string>
              testId="goal-new-project" ariaLabel={tr('board.goal.project')} value={project} onChange={setPicked}
              options={projects.map((p) => ({ value: p.projectId, label: p.name }))} className={INPUT}
            />
          </label>
        )}
        <label className="flex flex-col gap-1 text-compact text-app-text-secondary">{tr('board.goal.name')}
          <input autoFocus className={INPUT} value={title} onChange={(e) => setTitle(e.target.value)} data-testid="goal-new-name" />
        </label>
        <label className="flex flex-col gap-1 text-compact text-app-text-secondary">{tr('board.goal.firstGroup')}
          <input className={INPUT} value={group} placeholder={tr('board.goal.defaultGroup')} list="goal-new-groups" onChange={(e) => setGroup(e.target.value)} />
          <datalist id="goal-new-groups">{areas.map((a) => <option key={a} value={a} />)}</datalist>
        </label>
        {failed && <p role="alert" className="text-compact text-rose-800 dark:text-rose-300">{tr('board.goal.writeFailed')}</p>}
        <button type="submit" className={`${PRIMARY} self-start`} disabled={!ready} data-testid="goal-new-create">{tr('board.goal.create')}</button>
      </form>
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

export function GoalPanel({ goal, forecast, tree, actions, hidden, onClose, onOpenTask, onRenamed, onRetry }: {
  goal: Goal; forecast: GoalForecast | null | undefined; tree: PlanTree | null; actions: GoalActions; hidden?: boolean;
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
  const state = goalState(goal, forecast);
  const project = tree?.projects.find((p) => p.projectId === goal.projectId);
  const loose = (project?.unplaced.tasks ?? []).filter((c) => c.status !== 'done');
  const otherAreas = (project?.areas ?? []).map((a) => a.name).filter((n) => !goal.groups.some((g) => g.areaName === n));
  // The group of the cards with no area is not a place of the plan: it cannot be moved, filled or removed.
  const areas = goal.groups.filter((g) => g.milestoneId !== null);
  const groupName = (g: GoalGroup) => (g.milestoneId === null ? tr('board.goal.noArea') : g.areaName);
  const trends = forecast?.trends;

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
      <button type="button" className="flex min-w-0 flex-1 items-start gap-2 px-2 py-1.5 text-left coarse:min-h-11" onClick={() => onOpenTask(card.id)}>
        <StatusIcon status={card.status} className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 flex-1 break-words text-body-lg leading-5 text-app-text">
          {card.text}
          {note && <span title={stripMarkdown(note)} className="mt-0.5 line-clamp-2 text-compact text-app-text-secondary">{stripMarkdown(note)}</span>}
        </span>
      </button>
      {group && (
        <span className={ROW_ACTIONS}>
          {areas.some((g) => g !== group) && (
            <PickMenu
              label={tr('board.goal.moveTo')} icon={<MoveRight className="h-3.5 w-3.5" aria-hidden="true" />}
              items={areas.filter((g) => g !== group)} itemLabel={(g) => g.areaName}
              onPick={(g) => void run(actions.link(card.id, g.milestoneId!))}
            />
          )}
          <button type="button" className={ICON_BUTTON} aria-label={tr('board.goal.removeCard')} title={tr('board.goal.removeCard')} onClick={() => void run(actions.unlink(card.id))}>
            <Unlink className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </span>
      )}
    </li>
  );

  return (
    <Sheet label={goal.title} hidden={hidden} onClose={onClose}>
      <div className="flex shrink-0 items-start gap-1 border-b border-app-border px-3 py-2">
        {naming === 'goal' ? (
          <div className="min-w-0 flex-1">
            <NameForm
              label={tr('board.goal.name')} initial={goal.title} submit={tr('board.goal.save')} onCancel={() => setNaming(null)}
              onSubmit={(title) => { setNaming(null); void run(actions.rename(goal, title).then(() => onRenamed(goalKey(goal.projectId, title)))); }}
            />
          </div>
        ) : <>
          <h2 className="min-w-0 flex-1 break-words py-0.5 text-title font-semibold leading-snug text-app-text">{goal.title}</h2>
          <button type="button" data-testid="goal-rename" className={ICON_BUTTON} aria-label={tr('board.goal.rename')} title={tr('board.goal.rename')} onClick={() => setNaming('goal')}>
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </>}
        <CloseButton onClose={onClose} />
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
        <div>
          <GoalProgress {...goalCounts(goal, forecast)} />
          <p className="mt-2 text-body-lg leading-5"><GoalDateLine state={state} locale={locale} /></p>
          {forecast?.brake && state.kind !== 'finished' && <GoalBrake label={forecast.brake.label} className="block text-compact text-app-text" />}
          {state.kind === 'failed' && (
            <button type="button" data-testid="goal-retry" className={`${QUIET} mt-1 inline-flex items-center gap-1.5 border border-app-border`} onClick={onRetry}>
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />{tr('board.goal.retry')}
            </button>
          )}
          {failed && <p role="alert" className="mt-2 text-compact text-rose-800 dark:text-rose-300">{tr('board.goal.writeFailed')}</p>}
        </div>

        {goal.waiting.length > 0 && (
          <section aria-label={tr('board.goal.waitingTitle')}>
            <h3 className="text-compact font-semibold text-app-text">{tr('board.goal.waitingTitle')} · {goal.waiting.length}</h3>
            <ul className="mt-1">
              {(allWaiting ? goal.waiting : goal.waiting.slice(0, WAITING_PREVIEW)).map((t) => cardRow({
                id: t.id, text: t.text, status: t.status, stage: null, dispatchState: null, projectId: t.projectId,
                assignedTopicId: null, originTopicId: null, updatedAt: '', signals: [], sources: [],
              }, null, t.waitOnPerson?.detail ?? tr(`board.goal.decide.${t.waitOnPerson?.reason ?? 'review'}`)))}
            </ul>
            {!allWaiting && goal.waiting.length > WAITING_PREVIEW && (
              <button type="button" data-testid="goal-all-waiting" className={QUIET} onClick={() => setAllWaiting(true)}>
                {tr('board.goal.showAllWaiting', { count: goal.waiting.length })}
              </button>
            )}
          </section>
        )}

        <section aria-label={tr('board.goal.groups')}>
          <h3 className="text-compact font-semibold text-app-text">{tr('board.goal.groups')}</h3>
          <ul className="mt-1 space-y-1">
            {goal.groups.map((group) => {
              const id = group.milestoneId ?? '';
              const index = areas.indexOf(group);
              const placed = index >= 0;
              const expanded = open.has(id);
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
                    <button type="button" aria-expanded={expanded} onClick={() => toggle(id)} className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left coarse:min-h-11">
                      <ChevronRight className={`h-3.5 w-3.5 shrink-0 text-app-text-secondary ${expanded ? 'rotate-90' : ''}`} aria-hidden="true" />
                      <span className="min-w-0 flex-1 break-words text-body-lg text-app-text">{groupName(group)}</span>
                      <span className="shrink-0 text-compact text-app-text-secondary">{tr('board.goal.shortOf', groupCounts(group, forecast))}</span>
                    </button>
                    {placed && <span className={ROW_ACTIONS}>
                      {areas.length > 1 && <>
                        <button type="button" className={ICON_BUTTON} disabled={index === 0} aria-label={tr('board.goal.moveUp')} title={tr('board.goal.moveUp')} onClick={() => void run(actions.swapAreas(group, areas[index - 1]!))}>
                          <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button type="button" className={ICON_BUTTON} disabled={index === areas.length - 1} aria-label={tr('board.goal.moveDown')} title={tr('board.goal.moveDown')} onClick={() => void run(actions.swapAreas(group, areas[index + 1]!))}>
                          <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </>}
                    <PickMenu
                      label={tr('board.goal.addCard')} icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                      items={loose} itemLabel={(c) => c.text}
                      onPick={(c) => { setOpen((prev) => new Set(prev).add(id)); void run(actions.link(c.id, id)); }}
                    />
                    {areas.length > 1 && (
                      <button
                        type="button" className={ICON_BUTTON} aria-label={tr('board.goal.removeGroup')} title={tr('board.goal.removeGroup')}
                        onClick={async () => {
                          if (await confirm({ title: tr('board.goal.removeGroup'), body: tr('board.goal.removeGroupBody', { name: group.areaName }), confirmLabel: tr('board.goal.removeGroup') })) await run(actions.removeGroup(id));
                        }}
                      ><Trash2 className="h-3.5 w-3.5" aria-hidden="true" /></button>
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
              <button type="button" data-testid="goal-add-group" className={`${QUIET} inline-flex items-center gap-1.5`} onClick={() => setNaming('group')}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />{tr('board.goal.addGroup')}
              </button>
            )}
          </div>
        </section>

        <section aria-label={tr('board.goal.tidy')} data-testid="goal-tidy">
          <h3 className="text-compact font-semibold text-app-text">{tr('board.goal.tidy')} · {goal.attention.length}</h3>
          {goal.attention.length === 0
            ? <p className="mt-1 text-compact text-app-text-secondary">{tr('board.goal.tidyNone')}</p>
            : <ul className="mt-1">{goal.attention.map((c) => cardRow(c, null, c.signals.map((s) => tr(SIGNAL_WORD[s])).join(' · ')))}</ul>}
        </section>

        <section aria-label={tr('board.goal.trends')} data-testid="goal-trends" className="space-y-2">
          <h3 className="text-compact font-semibold text-app-text">{tr('board.goal.trends')}</h3>
          {trends ? <>
            <Trend label={tr('board.goal.trend.closed')} values={trends.closedPerDay} format={(v) => String(Math.round(v))} />
            <Trend label={tr('board.goal.trend.life')} values={trends.lifeHours} format={(v) => tr('board.goal.hours', { hours: Math.round(v) })} />
            <Trend label={tr('board.goal.trend.bounce')} values={trends.bounceShare} format={(v) => `${Math.round(v * 100)}%`} />
          </> : <p className="text-compact text-app-text-secondary">{tr('board.goal.trendsLater')}</p>}
        </section>

        <button
          type="button" data-testid="goal-dissolve" className={`${QUIET} inline-flex items-center gap-1.5`}
          onClick={async () => {
            if (!await confirm({ title: tr('board.goal.dissolve'), body: tr('board.goal.dissolveBody', { name: goal.title }), confirmLabel: tr('board.goal.dissolve') })) return;
            await run(actions.dissolve(goal).then(onClose));
          }}
        ><Trash2 className="h-3.5 w-3.5" aria-hidden="true" />{tr('board.goal.dissolve')}</button>
      </div>
    </Sheet>
  );
}
