import '../../lib/i18n-board-words';
import { GitMerge } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { landingOf } from '../../../../shared/step-owners';
import { reviewPlaceOf } from '../../lib/reviewPlace';

/**
 * HOW A CARD WILL END, marked only where it ends with nobody asked: that is the one that acts without the person, and
 * a mark on every other card would say what they already expect. The rule is the steps' own (`landingOf`).
 */
export function LandingMark({ task }: { task: BoardTask }) {
  const tr = useT();
  if (task.archived || (task.status !== 'todo' && task.status !== 'in_progress' && task.status !== 'review')) return null;
  // A card that asks says so itself, whatever its rule.
  if (reviewPlaceOf(task)?.section === 'you') return null;
  if (landingOf({ autoMergeIntent: task.autoMergeIntent ?? 'board', ownership: task.ownership }) !== 'alone') return null;
  const why = tr(task.autoMergeIntent === 'yes' ? 'board.landing.aloneCard' : 'board.landing.aloneProject');
  return (
    <span data-testid="card-landing" role="img" title={why} aria-label={why} className="inline-flex shrink-0 text-app-text-muted">
      <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />
    </span>
  );
}
