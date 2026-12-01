import { useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { Button } from '../../ui/primitives/Button';
import { Select } from '../Shared/Select';
import { DEFAULT_DEFER_HORIZON_HOURS, DEFER_HORIZON_CHOICES } from './deferredCards';

/** The quiet foot of a column: the cards that cannot move yet, folded into one row that opens in place. */
export function DeferredRow({ colKey, tasks, horizonHours, onHorizon, foldable, renderCard }: {
  colKey: string; tasks: readonly BoardTask[]; horizonHours: number; foldable: number;
  onHorizon: (hours: number) => void; renderCard: (t: BoardTask) => ReactNode;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  // Folding is off: keep one quiet way back, otherwise the choice could not be undone from the board.
  if (tasks.length === 0 && horizonHours === 0 && foldable > 0) {
    return (
      <div data-testid={`kanban-column-later-resume-${colKey}`} className="pt-1">
        <Button variant="ghost" size="sm" onClick={() => { setOpen(false); onHorizon(DEFAULT_DEFER_HORIZON_HOURS); }} className="w-full justify-start">
          <span className="truncate">{tr('board.later.fold')}</span>
        </Button>
      </div>
    );
  }
  if (tasks.length === 0) return null;
  return (
    <div data-testid={`kanban-column-later-${colKey}`} data-open={open || undefined} className="pt-1">
      <div className="flex items-center gap-1">
        <div data-testid={`kanban-column-later-toggle-${colKey}`} data-expanded={open} className="min-w-0 flex-1">
          <Button
            variant="ghost" size="sm" icon={open ? ChevronDown : ChevronRight}
            onClick={() => setOpen((v) => !v)} className="w-full justify-start"
          >
            <span className="truncate">{tr('board.later.row', { n: tasks.length })}</span>
          </Button>
        </div>
        {open && (
          <Select
            ariaLabel={tr('board.later.horizon')} align="right"
            testId={`kanban-column-later-horizon-${colKey}`}
            value={String(horizonHours)}
            options={[...new Set([...DEFER_HORIZON_CHOICES, horizonHours])].sort((a, b) => a - b).map((h) => ({
              value: String(h), label: h === 0 ? tr('board.later.never') : tr('board.later.hours', { n: h }),
            }))}
            onChange={(v) => onHorizon(Number(v))}
            className="shrink-0 text-compact leading-4 text-app-text-secondary"
          />
        )}
      </div>
      {open && <div className="space-y-2 pt-1">{tasks.map((t) => renderCard(t))}</div>}
    </div>
  );
}
