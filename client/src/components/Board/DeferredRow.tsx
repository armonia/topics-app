import { useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { boardStorageKey, writeBoardPreference } from './boardGeometry';
import { BOARD_DEFER_HORIZON_STORAGE_KEY, DEFER_HORIZON_CHOICES } from './deferredCards';

/** The quiet foot of a column: the cards that cannot move yet, folded into one row that opens in place. */
export function DeferredRow({ colKey, boardId, tasks, horizonHours, onHorizon, renderCard }: {
  colKey: string; boardId: string; tasks: readonly BoardTask[]; horizonHours: number;
  onHorizon: (hours: number) => void; renderCard: (t: BoardTask) => ReactNode;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  if (tasks.length === 0) return null;
  return (
    <div data-testid={`kanban-column-later-${colKey}`} data-open={open || undefined} className="pt-1">
      <div className="flex items-center gap-1">
        <button
          type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
          data-testid={`kanban-column-later-toggle-${colKey}`}
          className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-2 py-1.5 text-compact leading-4 text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/5"
        >
          <ChevronRight className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
          <span className="truncate">{tr('board.later.row', { n: tasks.length })}</span>
        </button>
        {open && (
          <select
            aria-label={tr('board.later.horizon')} title={tr('board.later.horizonTitle')}
            value={horizonHours}
            onChange={(e) => {
              const hours = Number(e.target.value);
              writeBoardPreference(boardStorageKey(BOARD_DEFER_HORIZON_STORAGE_KEY, boardId), String(hours));
              onHorizon(hours);
            }}
            className="shrink-0 rounded border border-app-border bg-transparent px-1 text-compact leading-4 text-app-text-secondary"
          >
            {[...new Set([...DEFER_HORIZON_CHOICES, horizonHours])].sort((a, b) => a - b).map((h) => (
              <option key={h} value={h}>{h === 0 ? tr('board.later.never') : tr('board.later.hours', { n: h })}</option>
            ))}
          </select>
        )}
      </div>
      {open && <div className="space-y-2 pt-1">{tasks.map((t) => renderCard(t))}</div>}
    </div>
  );
}
