/**
 * WHERE THE WORK OF A CHAT GOES (CHAT-WORK-01): a panel on the right when the
 * CHAT is wide enough, one row over the composer otherwise. The chat's own
 * width decides, never the window's: a split, an open file or a tablet make a
 * narrow chat on a wide screen.
 */
export const WORK_PANEL_MIN_CHAT = 1_120;
export const WORK_PANEL_WIDTH = 320;
const GAP = 16;

export interface WorkLayout {
  /** What opening the row shows: the panel beside the text, or a sheet over it. */
  mode: 'panel' | 'sheet';
  /** Room taken from the chat on the right while the panel is open. */
  inset: number;
  /** The panel's distance from the chat's right edge. */
  right: number;
}

/** `measure`: the reading column, in px; not finite when the text uses the whole width. */
export function workLayout(chatWidth: number, measure: number, open: boolean): WorkLayout {
  if (chatWidth < WORK_PANEL_MIN_CHAT) return { mode: 'sheet', inset: 0, right: 0 };
  const aside = (chatWidth - (Number.isFinite(measure) ? measure : chatWidth)) / 2;
  // Wide enough to stand in the margin: the text does not move at all, and the panel stays near it, not at the far edge.
  if (aside >= WORK_PANEL_WIDTH + 2 * GAP) return { mode: 'panel', inset: 0, right: Math.round(aside - GAP - WORK_PANEL_WIDTH) };
  return { mode: 'panel', inset: open ? WORK_PANEL_WIDTH + GAP : 0, right: GAP };
}
