/** The goals' two commands in the board bar: a new one, and whether their cards stay inside them. */
import { Layers, Target } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { TOOLBAR_CONTROL_H, TOOLBAR_ICON_W } from './constants';

const BUTTON = `grid ${TOOLBAR_CONTROL_H} ${TOOLBAR_ICON_W} shrink-0 place-items-center rounded`;
const IDLE = 'text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/5';

export function GoalToolbar({ hasGoals, gathering, onGathering, onNew }: {
  hasGoals: boolean; gathering: boolean; onGathering: (next: boolean) => void; onNew: () => void;
}) {
  const tr = useT();
  const toggle = tr(gathering ? 'board.goal.showCards' : 'board.goal.hideCards');
  return <>
    <button type="button" data-testid="board-new-goal" className={`${BUTTON} ${IDLE}`} aria-label={tr('board.goal.new')} title={tr('board.goal.new')} onClick={onNew}>
      <Target className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
    {hasGoals && (
      <button
        type="button" data-testid="board-goal-cards-toggle" aria-pressed={!gathering} aria-label={toggle} title={toggle}
        className={`${BUTTON} ${gathering ? IDLE : 'bg-black/10 dark:bg-white/15 text-primary'}`}
        onClick={() => onGathering(!gathering)}
      ><Layers className="h-3.5 w-3.5" aria-hidden="true" /></button>
    )}
  </>;
}
