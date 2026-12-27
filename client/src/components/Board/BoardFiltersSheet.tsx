/**
 * The phone's board bar: the search and ONE button, which opens everything else
 * in a sheet (what to show, how to read it, the rest). The same controls the
 * wide bar draws in a row were three screens of sideways scrolling at 390 px.
 */
import '../../lib/i18n-board-words';
import { SlidersHorizontal } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import { Menu } from '../Shared/Menu';
import { TOOLBAR_CONTROL_H } from './constants';

export function BoardFiltersSheet({ active, show, view, more }: { active: number; show: ReactNode; view: ReactNode; more: ReactNode }) {
  const tr = useT();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const label = tr('board.sheet.title');
  return (
    <>
      <button
        ref={anchorRef} type="button" data-testid="board-filters-open" aria-haspopup="dialog" aria-expanded={open}
        aria-label={active ? `${label}, ${tr('board.sheet.active', { n: active })}` : label} title={label}
        onClick={() => setOpen((v) => !v)}
        className={`relative grid ${TOOLBAR_CONTROL_H} w-11 shrink-0 place-items-center rounded-md ${open || active ? 'bg-black/10 text-app-text dark:bg-white/15' : 'bg-black/5 text-app-text-secondary dark:bg-white/5'}`}
      >
        <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
        {active > 0 && <span data-testid="board-filters-count" className="absolute right-0.5 top-0.5 min-w-4 rounded-full bg-primary px-1 text-center text-mini leading-4 text-white">{active}</span>}
      </button>
      <Menu open={open} anchorRef={anchorRef} onClose={() => setOpen(false)} align="right" width="panel" role="dialog" unmanagedFocus ariaLabel={label} testId="board-filters-sheet">
        <div className="flex flex-col gap-4 px-3 pb-3 pt-1">
          <SheetSection title={tr('board.sheet.show')}>{show}</SheetSection>
          <SheetSection title={tr('board.sheet.view')}>{view}</SheetSection>
          <SheetSection title={tr('board.sheet.more')}>{more}</SheetSection>
        </div>
      </Menu>
    </>
  );
}

function SheetSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-1.5 text-compact font-medium text-app-text-secondary">{title}</h3>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </section>
  );
}
