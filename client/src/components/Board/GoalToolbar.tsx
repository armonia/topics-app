/**
 * The goals' commands: a new one, the finished and empty ones (they take no
 * room in the columns), and whether cards stay inside their goal.
 *
 * They follow the rule of the project chips (`ProjectFilterPicker`): the menu
 * («Group by») always holds them all, and the board bar shows them as buttons
 * only in the room its other controls leave free. At 1440px with the sidebar
 * and the file pane open that room is 3px, and the buttons pushed the bar past
 * its right edge.
 */
import '../../lib/i18n-board-words';
import { useLayoutEffect, useRef, useState } from 'react';
import { Layers, Plus, Target } from 'lucide-react';
import { Menu } from '../Shared/Menu';
import { useT } from '../../hooks/useT';
import { Button, RowButton } from '../../ui/primitives/Button';
import { TOOLBAR_CONTROL_H, TOOLBAR_ICON_W } from './constants';
import type { Goal } from './goals';

export interface GoalCommands {
  hasGoals: boolean; others: readonly Goal[]; showProject: boolean; gathering: boolean;
  onGathering: (next: boolean) => void; onNew: () => void; onOpen: (key: string) => void;
}

// The board bar's square: its own height and width over the primitive's padding.
const BUTTON = `${TOOLBAR_CONTROL_H} ${TOOLBAR_ICON_W} rounded-sm! px-0!`;
const ITEM = 'flex items-start gap-2 px-3 py-1.5 text-compact text-app-text';

/** The room the buttons ask for: each one's width plus the bar's gap before it. */
const SLOT = { one: 'max-w-7 coarse:max-w-12', two: 'max-w-14 coarse:max-w-24' } as const;

/**
 * The slot takes the bar's free room before the project chips do, up to the
 * width of its buttons, and adds nothing when there is none: its basis is zero
 * and the negative margin gives back the gap it causes (the buttons sit at the
 * end, so that gap needs no padding, which would be a width of its own). Its width does not
 * depend on what it draws, so showing the buttons cannot change the answer.
 */
export function GoalToolbar(props: GoalCommands) {
  const slot = useRef<HTMLDivElement>(null);
  const [fits, setFits] = useState(false);
  useLayoutEffect(() => {
    const el = slot.current;
    if (!el) return;
    const measure = () => setFits(el.offsetWidth >= parseFloat(getComputedStyle(el).maxWidth) - 0.5);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [props.hasGoals]);
  return (
    <div ref={slot} data-testid="board-goal-slot" className={`-ml-1 flex min-w-0 grow-999 basis-0 items-center justify-end gap-1 ${props.hasGoals ? SLOT.two : SLOT.one}`}>
      {fits && <GoalButtons {...props} />}
    </div>
  );
}

function GoalButtons({ hasGoals, others, showProject, gathering, onGathering, onNew, onOpen }: GoalCommands) {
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
      <GoalRows others={others} showProject={showProject} onNew={onNew} onOpen={onOpen} close={() => setOpen(false)} />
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

/** The same commands inside the «Group by» menu, where they are at any width. */
export function GoalMenuCommands({ hasGoals, gathering, onGathering, close, ...rows }: GoalCommands & { close: () => void }) {
  const tr = useT();
  return (
    <div role="menu" aria-label={tr('board.goal.menu')} className="mt-1 border-t border-app-border">
      {hasGoals && (
        <RowButton role="menuitem" data-testid="goal-menu-cards-toggle" className={ITEM} onClick={() => { close(); onGathering(!gathering); }}>
          <Layers className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{tr(gathering ? 'board.goal.showCards' : 'board.goal.hideCards')}</span>
        </RowButton>
      )}
      <GoalRows {...rows} close={close} />
    </div>
  );
}

function GoalRows({ others, showProject, onNew, onOpen, close }: Pick<GoalCommands, 'others' | 'showProject' | 'onNew' | 'onOpen'> & { close: () => void }) {
  const tr = useT();
  return (
    <div className="max-h-72 overflow-y-auto py-1">
      <RowButton role="menuitem" data-testid="goal-menu-new" className={ITEM} onClick={() => { close(); onNew(); }}>
        <Plus className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />{tr('board.goal.new')}
      </RowButton>
      {others.length > 0 && <p className="border-t border-app-border px-3 pb-1 pt-2 text-mini text-app-text-muted">{tr('board.goal.others')}</p>}
      {others.map((g) => (
        <RowButton key={g.key} role="menuitem" data-testid="goal-menu-other" className={ITEM} onClick={() => { close(); onOpen(g.key); }}>
          <span className="min-w-0 flex-1 break-words">
            {g.title}
            {showProject && <span className="block truncate text-mini text-app-text-muted">{g.projectName}</span>}
          </span>
          <span className="shrink-0 text-app-text-secondary">{tr(g.closed ? 'board.goal.closed' : g.total === 0 ? 'board.goal.empty' : 'board.goal.finished')}</span>
        </RowButton>
      ))}
    </div>
  );
}
