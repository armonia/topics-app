/**
 * One open goal as the board draws it, at the head of «In progress»: title, how
 * much is done, when it should end, what slows it down, how many wait for you.
 * It opens in the right panel (`GoalPanel`).
 */
import { useEffect, useRef } from 'react';
import { useLocale, useT } from '../../hooks/useT';
import { goalState, type Goal, type GoalForecast } from './goals';
import { GoalDateLine, GoalProgress } from './goalBits';

export function GoalCard({ goal, forecast, showProject, open, onOpen }: {
  goal: Goal; forecast: GoalForecast | null | undefined; showProject: boolean; open: boolean;
  onOpen: (key: string) => void;
}) {
  const tr = useT();
  const locale = useLocale();
  const state = goalState(goal, forecast);
  const waiting = goal.waiting.length;
  // Nothing to follow (no card yet, or all done): one line, so the goals that move are seen first.
  const quiet = (state.kind === 'finished' || state.kind === 'empty') && waiting === 0;
  // The panel takes width from the columns: the card it belongs to stays in view.
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    return () => cancelAnimationFrame(frame);
  }, [open]);
  return (
    <button
      ref={ref}
      type="button" data-testid="goal-card" data-goal-state={state.kind} aria-expanded={open} data-goal-key={goal.key}
      onClick={() => onOpen(goal.key)}
      className={`block w-full shrink-0 rounded-lg border border-app-border ${quiet ? 'px-3 py-2' : 'p-3'} text-left shadow-sm hover:bg-black/5 dark:hover:bg-white/5 ${open ? 'bg-black/5 dark:bg-white/10' : 'bg-surface'}`}
    >
      {showProject && <span title={goal.projectName} className="block truncate text-mini text-app-text-muted">{goal.projectName}</span>}
      <span className={`block break-words leading-snug text-app-text ${quiet ? 'text-body-lg' : 'text-title font-semibold'}`}>{goal.title}</span>
      {quiet ? (
        <span className="mt-0.5 block text-compact"><GoalDateLine state={state} locale={locale} /></span>
      ) : <>
      <GoalProgress done={goal.done} total={goal.total} />
      <span className="mt-2 block text-body-lg leading-5"><GoalDateLine state={state} locale={locale} /></span>
      {forecast?.brake && state.kind !== 'finished' && (
        <span data-testid="goal-brake" className="mt-0.5 block break-words text-compact text-app-text">
          {tr('board.goal.slowedBy', { what: forecast.brake.label })}
        </span>
      )}
      {waiting > 0 && (
        <span data-testid="goal-waiting" className="mt-2 inline-flex rounded bg-amber-500/15 px-1.5 py-0.5 text-compact font-medium text-amber-800 dark:text-amber-300">
          {tr(waiting === 1 ? 'board.goal.waitingOne' : 'board.goal.waitingMany', { count: waiting })}
        </span>
      )}
      </>}
    </button>
  );
}
