/**
 * WHERE THE WORK PANEL ENDS (CHAT-WORK-01). It lies in one column of the chat with things that must stay readable: the
 * line of the message being answered over it, a question that waits for the person and the small window of the chat's
 * pages under it. None can be raised over another by a number, and none should be covered: the panel takes the room
 * between them, and is no taller than what it holds.
 */
export interface Span { left: number; right: number; top: number; bottom: number }

/** Said by the window of the chat's pages when its box changes: it lives in another tree. */
export const PAGES_WINDOW_MOVED = 'topics:pages-window-moved';

const GAP = 8;
/** Its head and one row. With less than this it stays where it was: a window dragged there by hand lies over it. */
const MIN_ROOM = 120;

/** `free`: the panel with nothing in its column. All in the window's coordinates. */
export function workPanelRoom(free: Span, above: readonly Span[], below: readonly Span[]): { top: number; bottom: number } {
  const crosses = (s: Span) => s.right > free.left && s.left < free.right && s.bottom > s.top && s.bottom > free.top && s.top < free.bottom;
  const top = Math.max(free.top, ...above.filter(crosses).map((s) => s.bottom + GAP));
  const bottom = Math.min(free.bottom, ...below.filter((s) => crosses(s) && s.top - GAP - top >= MIN_ROOM).map((s) => s.top - GAP));
  return bottom - top >= MIN_ROOM ? { top, bottom } : free;
}
