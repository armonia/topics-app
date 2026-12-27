/**
 * A page's own commands, on the window's title row (CHROME-UNDER-03).
 *
 * With the tabs at the side the title of the pane is already on that row, so a
 * second fixed bar with the same name under it said everything twice and left
 * the text scrolling in the gap between the two. The commands go beside the
 * title, before the «+»; where that row is not there (tabs on top, a phone) or
 * is too narrow for them, they are the first row of the page and scroll with it.
 */
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { usePaneAlive } from '../../state/paneLiveness';

/** Where the cell's title row takes them; null without that row. */
export const TitleCommandsSlot = createContext<HTMLElement | null>(null);

/** Under this the row belongs to the title: name, commands and «+» would not fit. */
const ROOM_PX = 520;

function useRoom(slot: HTMLElement | null): boolean {
  const [room, setRoom] = useState(false);
  useLayoutEffect(() => {
    const row = slot?.closest('[data-testid="cell-title-row"]');
    if (!row) return;
    const read = () => setRoom(row.clientWidth >= ROOM_PX);
    const ro = new ResizeObserver(read);
    ro.observe(row);
    read();
    return () => ro.disconnect();
  }, [slot]);
  return !!slot && room;
}

export function TitleCommands({ children, className }: {
  children: (inTitle: boolean) => ReactNode;
  /** The row they are in the page, when the title has no room for them. */
  className: string;
}) {
  const slot = useContext(TitleCommandsSlot);
  const alive = usePaneAlive();
  const inTitle = useRoom(slot);
  if (!inTitle || !slot) return <div data-testid="page-commands" className={className}>{children(false)}</div>;
  // The row is one for all the panes of the cell: only the one in front writes on it.
  return alive ? createPortal(children(true), slot) : null;
}
