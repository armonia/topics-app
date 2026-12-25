/**
 * The goals' commands in the board bar: a new one, the finished and empty ones
 * (they take no room in the columns), and whether cards stay inside their goal.
 */
import { useRef, useState } from 'react';
import { Layers, Plus, Target } from 'lucide-react';
import { Menu } from '../Shared/Menu';
import { useT } from '../../hooks/useT';
import { Button, RowButton } from '../../ui/primitives/Button';
import { TOOLBAR_CONTROL_H, TOOLBAR_ICON_W } from './constants';
import type { Goal } from './goals';

// The board bar's square: its own height and width over the primitive's padding.
const BUTTON = `${TOOLBAR_CONTROL_H} ${TOOLBAR_ICON_W} rounded-sm! px-0!`;
const ITEM = 'flex items-start gap-2 px-3 py-1.5 text-compact text-app-text';

export function GoalToolbar({ hasGoals, others, showProject, gathering, onGathering, onNew, onOpen }: {
  hasGoals: boolean; others: readonly Goal[]; showProject: boolean; gathering: boolean;
  onGathering: (next: boolean) => void; onNew: () => void; onOpen: (key: string) => void;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const label = tr(others.length ? 'board.goal.menu' : 'board.goal.new');
  const toggle = tr(gathering ? 'board.goal.showCards' : 'board.goal.hideCards');
  return <>
    <Button
      buttonRef={anchor} testId="board-new-goal" variant="ghost" size="sm" className={BUTTON} label={label} title={label}
      hasPopup={others.length ? 'menu' : undefined} expanded={others.length ? open : undefined}
      onClick={() => (others.length ? setOpen((v) => !v) : onNew())}
    >
      <Target className="h-3.5 w-3.5" aria-hidden="true" />
    </Button>
    <Menu open={open && others.length > 0} anchorRef={anchor} onClose={() => setOpen(false)} width="list" ariaLabel={label}>
      <div className="max-h-72 overflow-y-auto py-1">
        <RowButton role="menuitem" data-testid="goal-menu-new" className={ITEM} onClick={() => { setOpen(false); onNew(); }}>
          <Plus className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />{tr('board.goal.new')}
        </RowButton>
        <p className="border-t border-app-border px-3 pb-1 pt-2 text-mini text-app-text-muted">{tr('board.goal.others')}</p>
        {others.map((g) => (
          <RowButton key={g.key} role="menuitem" data-testid="goal-menu-other" className={ITEM} onClick={() => { setOpen(false); onOpen(g.key); }}>
            <span className="min-w-0 flex-1 break-words">
              {g.title}
              {showProject && <span className="block truncate text-mini text-app-text-muted">{g.projectName}</span>}
            </span>
            <span className="shrink-0 text-app-text-secondary">{tr(g.total === 0 ? 'board.goal.empty' : 'board.goal.finished')}</span>
          </RowButton>
        ))}
      </div>
    </Menu>
    {hasGoals && (
      <Button
        testId="board-goal-cards-toggle" variant="ghost" pressed={!gathering} label={toggle} title={toggle}
        className={`${BUTTON} ${gathering ? '' : 'bg-black/10 dark:bg-white/15 text-primary!'}`}
        onClick={() => onGathering(!gathering)}
      ><Layers className="h-3.5 w-3.5" aria-hidden="true" /></Button>
    )}
  </>;
}
