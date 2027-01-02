/**
 * WHERE THE WORK OF A CHAT GOES (CHAT-WORK-01): a panel on the right when the
 * CHAT is wide enough to stand beside its text, over the chat's right otherwise,
 * a sheet on the phone and in a chat no wider than the panel. The chat's own width decides between the first two, never
 * the window's: a split, an open file or a tablet make a narrow chat on a wide
 * screen.
 */
export const WORK_PANEL_MIN_CHAT = 1_120;
export const WORK_PANEL_WIDTH = 320;
/** A chat this narrow would be all panel: the sheet instead. The window of the pages, expanded, leaves one. */
const SHEET_UNDER = WORK_PANEL_WIDTH + 40;
const GAP = 16;

export interface WorkLayout {
  /** What opening shows: the panel beside the text, the same panel over it, or a sheet. */
  mode: 'panel' | 'over' | 'sheet';
  /** Room taken from the chat on the right while the panel is open. */
  inset: number;
  /** The panel's distance from the chat's right edge. */
  right: number;
  /** How many times it was opened or shut by hand in this sitting: nothing when it came back by itself. */
  hand?: number;
}

/** `measure`: the reading column, in px; not finite when the text uses the whole width. */
export function workLayout(chatWidth: number, measure: number, open: boolean, phone: boolean): WorkLayout {
  if (phone || chatWidth < SHEET_UNDER) return { mode: 'sheet', inset: 0, right: 0 };
  if (chatWidth < WORK_PANEL_MIN_CHAT) return { mode: 'over', inset: 0, right: GAP / 2 };
  const aside = (chatWidth - (Number.isFinite(measure) ? measure : chatWidth)) / 2;
  // Wide enough to stand in the margin: the text does not move at all, and the panel stays near it, not at the far edge.
  if (aside >= WORK_PANEL_WIDTH + 2 * GAP) return { mode: 'panel', inset: 0, right: Math.round(aside - GAP - WORK_PANEL_WIDTH) };
  return { mode: 'panel', inset: open ? WORK_PANEL_WIDTH + GAP : 0, right: GAP };
}
