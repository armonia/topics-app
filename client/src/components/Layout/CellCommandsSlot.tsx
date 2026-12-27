import { useCallback } from 'react';

/** The place, at the end of a project cell's bar, where the pane in front puts its commands. */
export function CellCommandsSlot({ cell, onSlot }: { cell: string; onSlot: (cell: string, slot: HTMLElement | null) => void }) {
  const ref = useCallback((el: HTMLDivElement | null) => onSlot(cell, el), [cell, onSlot]);
  return <div ref={ref} data-testid="cell-page-commands" className="strip-commands app-no-drag ml-auto mr-1.5 flex flex-shrink-0 items-center gap-2 empty:hidden" />;
}
