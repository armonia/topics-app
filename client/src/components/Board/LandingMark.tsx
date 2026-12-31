import '../../lib/i18n-board-words';
import { useRef, useState, type ReactNode } from 'react';
import { Check, GitMerge } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { boardApi, type BoardTask } from '../../lib/board';
import { RowButton, TextButton } from '../../ui/primitives/Button';
import { POPOVER_ITEM } from '../../lib/popoverStyles';
import { Menu } from '../Shared/Menu';
import { useToast } from '../Shared/Toast';
import { landingChoices, type Landing } from './landingChoices';
import { taskActionErrorMessage } from './taskActionError';

/**
 * HOW A CARD WILL END, in words, and the place to change it. Drawn only on one that lands with nobody asked
 * (`landsAlone`): that is the card that acts without the person. A press opens the same choice as the card's menu.
 * `children` replace the usual words where the row says more (the status line of a card going on).
 */
export function LandingMark({ task, children, className = '' }: { task: Landing & Pick<BoardTask, 'id' | 'projectId'>; children?: ReactNode; className?: string }) {
  const tr = useT();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const why = tr(task.autoMergeIntent === 'yes' ? 'board.landing.aloneCard' : 'board.landing.aloneProject');
  const choose = (value: NonNullable<BoardTask['autoMergeIntent']>) => {
    setOpen(false);
    boardApi.update(task.projectId, task.id, { autoMergeIntent: value })
      .catch((e: unknown) => toast.error(taskActionErrorMessage(e, tr, tr('board.landing.menu'))));
  };
  return (
    // The card under it opens on a press and lifts on a drag: neither starts from here, the menu included.
    <span className="contents" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <TextButton
        ref={anchor} tone="quiet" data-testid="card-landing" title={why} aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen((v) => !v)} className={`tap-expand ${className}`}
      >
        {children ?? <span className="flex items-center gap-1 whitespace-nowrap"><GitMerge className="h-3 w-3 shrink-0" aria-hidden="true" />{tr('board.landing.alone')}</span>}
      </TextButton>
      <Menu open={open} anchorRef={anchor} onClose={() => setOpen(false)} align="right" width="list" role="menu" ariaLabel={tr('board.landing.menu')} testId="card-landing-menu">
        <p className="px-2.5 pb-1 pt-1.5 text-compact leading-4 text-app-text-secondary">{why}</p>
        {landingChoices(task, tr).map((c) => (
          <RowButton key={c.value} role="menuitemradio" aria-checked={c.checked} data-testid={`card-landing-${c.value}`} onClick={() => choose(c.value)} className={POPOVER_ITEM}>
            <span className="min-w-0 flex-1">{c.label}</span>
            {c.checked && <Check className="h-3 w-3 shrink-0 text-emerald-400" />}
          </RowButton>
        ))}
      </Menu>
    </span>
  );
}
