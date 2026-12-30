/** The two lines a goal card and its panel share: how much is done, and when it ends. */
import '../../lib/i18n-board-words';
import { useT } from '../../hooks/useT';
import type { GoalState } from './goals';

export function GoalProgress({ counts }: { counts: { done: number; total: number } | null }) {
  const tr = useT();
  if (!counts) return null;
  const { done, total } = counts;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  return (
    <span className="mt-2 block">
      <span data-testid="goal-count" className="block text-compact text-app-text-secondary">{tr('board.goal.doneOf', { done, total })}</span>
      <span aria-hidden="true" className="mt-1 block h-1.5 overflow-hidden rounded-full bg-black/10 dark:bg-white/10">
        <span className="block h-full rounded-full bg-emerald-500" style={{ width: `${percent}%` }} />
      </span>
    </span>
  );
}

// A bare date is read as local: as UTC it would show the day before west of Greenwich.
const day = (iso: string, locale: string) => new Date(iso.length === 10 ? `${iso}T00:00` : iso).toLocaleDateString(locale, { day: 'numeric', month: 'long' });

/** The date set by hand for a version; the forecast is a line of its own. */
export function GoalTargetLine({ date, locale }: { date: string; locale: string }) {
  const tr = useT();
  return <span data-testid="goal-target" className="block text-compact text-app-text-secondary">{tr('board.goal.target', { date: day(date, locale) })}</span>;
}

const QUEUES = ['waiting_person', 'review', 'blocked', 'waiting_condition', 'queued', 'backlog', 'stalled'];

/** What slows a goal down, in words; a queue this screen does not know yet shows its own name. */
export function GoalBrake({ label, className }: { label: string; className: string }) {
  const tr = useT();
  const what = QUEUES.includes(label) ? tr(`board.goal.brake.${label}`) : label;
  return <span data-testid="goal-brake" className={className}>{tr('board.goal.slowedBy', { what })}</span>;
}

export function GoalDateLine({ state, locale, calm = false }: { state: GoalState; locale: string; /** Beside amber squares: a late date keeps the text's own ink, amber there means only «it waits for you». */ calm?: boolean }) {
  const tr = useT();
  switch (state.kind) {
    case 'empty': return <span className="text-app-text-secondary">{tr('board.goal.empty')}</span>;
    case 'finished': return <span className="font-semibold text-emerald-700 dark:text-emerald-400">{tr('board.goal.finished')}</span>;
    case 'unavailable': return <span className="text-app-text-secondary">{tr('board.goal.unavailable')}</span>;
    case 'no_pace': return <span className="text-app-text-secondary">{tr('board.goal.noPace')}</span>;
    case 'computing': return <span className="text-app-text-secondary">{tr('board.goal.computing')}</span>;
    case 'failed': return <span className="text-rose-800 dark:text-rose-300">{tr('board.goal.failed')}</span>;
    case 'on_time': return <span className="font-semibold text-app-text">{tr('board.goal.eta', { date: day(state.eta, locale) })}</span>;
    case 'late': return (
      <span className={`font-semibold ${calm ? 'text-app-text' : 'text-amber-800 dark:text-amber-300'}`}>
        {tr('board.goal.eta', { date: day(state.eta, locale) })}
        {' · '}
        {state.lateHours < 48
          ? tr('board.goal.lateHours', { hours: state.lateHours })
          : tr('board.goal.lateDays', { days: Math.round(state.lateHours / 24) })}
      </span>
    );
  }
}
