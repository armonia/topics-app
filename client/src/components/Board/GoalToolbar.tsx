/**
 * The goals' commands in the board bar: a new one, the finished and empty ones
 * (they take no room in the columns), and whether cards stay inside their goal.
 */
import { useRef, useState } from 'react';
import { Layers, Plus, Target } from 'lucide-react';
import { Menu } from '../Shared/Menu';
import { useT } from '../../hooks/useT';
import { TOOLBAR_CONTROL_H, TOOLBAR_ICON_W } from './constants';
import type { Goal } from './goals';

const BUTTON = `grid ${TOOLBAR_CONTROL_H} ${TOOLBAR_ICON_W} shrink-0 place-items-center rounded-sm`;
const IDLE = 'text-app-text-secondary hover:bg-app-hover';
const ITEM = 'flex w-full items-start gap-2 px-3 py-1.5 text-left text-compact text-app-text hover:bg-app-hover coarse:min-h-11';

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
    <button
      ref={anchor} type="button" data-testid="board-new-goal" className={`${BUTTON} ${IDLE}`} aria-label={label} title={label}
      aria-haspopup={others.length ? 'menu' : undefined} aria-expanded={others.length ? open : undefined}
      onClick={() => (others.length ? setOpen((v) => !v) : onNew())}
    >
      <Target className="h-3.5 w-3.5" aria-hidden="true" />
    </button>
    <Menu open={open && others.length > 0} anchorRef={anchor} onClose={() => setOpen(false)} minWidth={288} maxWidth={288} ariaLabel={label}>
      <div className="max-h-72 overflow-y-auto py-1">
        <button type="button" role="menuitem" data-testid="goal-menu-new" className={ITEM} onClick={() => { setOpen(false); onNew(); }}>
          <Plus className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />{tr('board.goal.new')}
        </button>
        <p className="border-t border-app-border px-3 pb-1 pt-2 text-mini text-app-text-muted">{tr('board.goal.others')}</p>
        {others.map((g) => (
          <button key={g.key} type="button" role="menuitem" data-testid="goal-menu-other" className={ITEM} onClick={() => { setOpen(false); onOpen(g.key); }}>
            <span className="min-w-0 flex-1 break-words">
              {g.title}
              {showProject && <span className="block truncate text-mini text-app-text-muted">{g.projectName}</span>}
            </span>
            <span className="shrink-0 text-app-text-secondary">{tr(g.total === 0 ? 'board.goal.empty' : 'board.goal.finished')}</span>
          </button>
        ))}
      </div>
    </Menu>
    {hasGoals && (
      <button
        type="button" data-testid="board-goal-cards-toggle" aria-pressed={!gathering} aria-label={toggle} title={toggle}
        className={`${BUTTON} ${gathering ? IDLE : 'bg-black/10 dark:bg-white/15 text-primary'}`}
        onClick={() => onGathering(!gathering)}
      ><Layers className="h-3.5 w-3.5" aria-hidden="true" /></button>
    )}
  </>;
}
