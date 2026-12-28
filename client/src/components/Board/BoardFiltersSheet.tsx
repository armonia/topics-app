/**
 * The board bar of a phone and a tablet: the search and ONE button, which opens
 * everything else in a sheet (what to show, how to read it, the rest). The same
 * controls the wide bar draws in a row were three screens of sideways scrolling
 * at 390 px, and ran 310 px past the edge at 834 (`useTabletBar`).
 */
import '../../lib/i18n-board-words';
import { SlidersHorizontal } from 'lucide-react';
import { useState, type ReactNode, type RefObject } from 'react';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { Menu } from '../Shared/Menu';

export function BoardFiltersSheet({ anchorRef, active, panel, show, view, more }: {
  anchorRef: RefObject<HTMLButtonElement | null>; active: number;
  /** Which side panel the board shows: a control of the sheet that opens one closes the sheet, or it would cover it. */
  panel: string;
  show: ReactNode; view: ReactNode; more: ReactNode;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [seenPanel, setSeenPanel] = useState(panel);
  if (panel !== seenPanel) {
    setSeenPanel(panel);
    setOpen(false);
  }
  const label = tr('board.sheet.title');
  return (
    <>
      <Button
        buttonRef={anchorRef} testId="board-filters-open" hasPopup="dialog" expanded={open} size="sm"
        label={active ? `${label}, ${tr('board.sheet.active', { n: active })}` : label} title={label}
        onClick={() => setOpen((v) => !v)} className="relative w-11 coarse:h-11"
      >
        <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
        {active > 0 && <span data-testid="board-filters-count" className="absolute right-0.5 top-0.5 min-w-4 rounded-full bg-primary px-1 text-center text-mini leading-4 text-white">{active}</span>}
      </Button>
      <Menu open={open} anchorRef={anchorRef} onClose={() => setOpen(false)} align="right" width="panel" role="dialog" unmanagedFocus ariaLabel={label} testId="board-filters-sheet" className="max-h-[70vh] overflow-y-auto">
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
