/**
 * One open goal as the board draws it, at the head of «In progress»: title, how
 * much is done, when it should end, what slows it down, how many wait for you,
 * and a square for every card it holds, because the columns do not list them.
 * At «Titles» it is as small as a title. It opens in the right panel (`GoalPanel`).
 */
import '../../lib/i18n-board-words';
import { useEffect, useRef } from 'react';
import { Wrench } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { Button, RowButton } from '../../ui/primitives/Button';
import { goalCounts, goalState, type Goal, type GoalForecast, type GoalSquares } from './goals';
import { CardSquares } from './CardSquares';
import type { OpenTask } from './constants';
import { GoalBrake, GoalDateLine, GoalProgress, GoalTargetLine } from './goalBits';

export function GoalCard({ goal, forecast, showProject, open, onOpen, squares, onOpenTask, titleOnly = false }: {
  goal: Goal; forecast: GoalForecast | null | undefined; showProject: boolean; open: boolean;
  onOpen: (key: string) => void;
  squares: GoalSquares | undefined;
  onOpenTask: OpenTask;
  /** The «Titles» stop: one line, and the squares. */
  titleOnly?: boolean;
}) {
  const tr = useT();
  const locale = useLocale();
  const state = goalState(goal, forecast);
  const counts = goalCounts(forecast);
  const waiting = goal.waiting.length;
  const technical = goal.technical.length;
  // Nothing to follow (no card yet, or all done): one line. The columns show such a goal only while it is open.
  const quiet = (state.kind === 'finished' || state.kind === 'empty') && waiting === 0 && technical === 0;
  // The panel takes width from the columns: the card it belongs to stays in view.
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const said = counts && tr('board.goal.doneOf', { done: counts.done, total: counts.total });
  return (
    <div data-zoom-box={goal.key} className={`shrink-0 overflow-hidden rounded border border-app-border shadow-sm ${open ? 'bg-app-inset' : 'bg-surface'}`}>
    <RowButton
      ref={ref}
      data-testid="goal-card" data-goal-state={state.kind} aria-expanded={open} data-goal-key={goal.key}
      onClick={() => onOpen(goal.key)}
      title={titleOnly && showProject ? `${goal.projectName}: ${goal.title}` : undefined}
      className={titleOnly ? 'flex items-center gap-2 px-2 py-1' : `block ${quiet ? 'px-3 py-2' : 'p-3'}`}
    >
      {titleOnly ? <>
        <span className="min-w-0 flex-1 truncate text-prose font-medium leading-5 text-app-text">{goal.title}</span>
        {counts && <span data-testid="goal-count" title={said ?? undefined} className="shrink-0 text-mini tabular-nums text-app-text-secondary">{tr('board.goal.shortOf', { done: counts.done, total: counts.total })}</span>}
      </> : <>
      {showProject && <span title={goal.projectName} className="block truncate text-mini text-app-text-muted">{goal.projectName}</span>}
      <span className={`block break-words leading-snug text-app-text ${quiet ? 'text-body-lg' : 'text-title font-semibold'}`}>{goal.title}</span>
      {quiet ? (
        <span className="mt-0.5 block text-compact"><GoalDateLine state={state} locale={locale} /></span>
      ) : <>
      <GoalProgress counts={counts} />
      <span className="mt-2 block text-body-lg leading-5"><GoalDateLine state={state} locale={locale} /></span>
      {goal.targetDate && <span className="block text-compact"><GoalTargetLine date={goal.targetDate} locale={locale} /></span>}
      {forecast?.brake && state.kind !== 'finished' && (
        <GoalBrake label={forecast.brake.label} className="mt-0.5 block break-words text-compact text-app-text" />
      )}
      {(waiting > 0 || technical > 0) && <span className="mt-2 flex flex-wrap items-stretch gap-1">
      {waiting > 0 && (
        <span data-testid="goal-waiting" className="inline-flex items-center rounded-xs bg-amber-500/15 px-1.5 py-0.5 text-compact font-medium text-amber-800 dark:text-amber-300">
          {tr(waiting === 1 ? 'board.goal.waitingOne' : 'board.goal.waitingMany', { count: waiting })}
        </span>
      )}
      {technical > 0 && (
        <span data-testid="goal-technical" className="inline-flex items-center gap-1 rounded-xs bg-black/5 px-1.5 py-0.5 text-compact text-app-text-secondary dark:bg-white/10">
          <Wrench className="h-3 w-3 shrink-0" aria-hidden="true" />{tr('board.goal.technical', { count: technical })}
        </span>
      )}
      </span>}
      </>}
      </>}
    </RowButton>
    {squares && squares.tasks.length > 0 && (
      <CardSquares tasks={squares.tasks} echo={squares.echo} label={goal.title} onOpen={onOpenTask} className={titleOnly ? 'px-2 pt-0.5 pb-2' : 'px-3 pb-3'} />
    )}
    </div>
  );
}

export function GoalsLoadError({ onRetry }: { onRetry: () => void }) {
  const tr = useT();
  return (
    <div role="alert" data-testid="goals-load-error" className="shrink-0 rounded border border-app-border bg-surface p-3 text-compact text-app-text">
      {tr('board.goal.loadFailed')}
      <Button variant="outline" size="compact" className="ml-2 coarse:min-h-11" onClick={onRetry}>{tr('board.goal.retry')}</Button>
    </div>
  );
}
