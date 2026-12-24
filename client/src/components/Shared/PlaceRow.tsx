/**
 * A place in a column of places: where it leads, whether one is there, and a
 * tint while something is dragged over it. A `Button` cannot be this row: it
 * takes no drop and has no way to say «you are here» (`aria-current`).
 */
import type { DragEvent, MouseEvent } from 'react';
import type { LucideIcon } from 'lucide-react';
import { SELECTED_SURFACE } from '../../lib/selectionStyles';

export function PlaceRow({ icon: Icon, label, current, target, onOpen, onDragOver, onDrop, onMenu }: {
  icon: LucideIcon;
  label: string;
  /** The page is showing this place, or something inside it. */
  current: boolean;
  /** A drag that may be dropped here is over the row. */
  target: boolean;
  onOpen: () => void;
  onDragOver: (e: DragEvent) => void;
  onDrop: (e: DragEvent) => void;
  /** Only where there is something to do with the place itself. */
  onMenu?: (e: MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      data-testid="place-row"
      aria-current={current ? 'page' : undefined}
      onClick={onOpen}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onContextMenu={onMenu}
      className={`flex h-7.5 items-center gap-2 rounded-md px-2 text-left text-prose text-app-text transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 coarse:h-11 ${target ? 'bg-primary/15' : current ? SELECTED_SURFACE : 'hover:bg-app-hover'}`}
    >
      <Icon size={15} className="shrink-0 text-app-text-secondary" aria-hidden="true" />
      <span className="min-w-0 truncate">{label}</span>
    </button>
  );
}
