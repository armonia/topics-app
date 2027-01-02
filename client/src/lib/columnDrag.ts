/**
 * Where the column goes while its edge is dragged, and what the release makes of it.
 *
 * `edge` is where the pointer puts the column's right edge. A finger moves the
 * column past its narrowest width: there it slides away with the finger instead
 * of standing still, and the release closes it. From closed it slides in the
 * same way, at the width it had.
 */

/**
 * How narrow and how wide the column drags. The narrow end is the width at
 * which its header still holds the window commands and its four tab buttons,
 * 34px each since 25/11, on the widest set of commands (Windows, 74px) with
 * 6px to spare. At the old 180 the bell ran under Search on a Mac, which is
 * the defect that once sent the bell's clicks to Search (sidebar-header-fit).
 */
export const SIDEBAR_MIN_W = 248;
export const SIDEBAR_MAX_W = 400;
export const clampSidebarWidth = (width: number): number => Math.max(SIDEBAR_MIN_W, Math.min(SIDEBAR_MAX_W, width));

/** Past the narrowest width by this much, a finger is closing the column and not setting it narrow. */
const CLOSE_PAST_PX = 40;
/** The mouse closes it as soon as it asks for less than the narrowest width, after this much of a drag. */
const MOUSE_CLOSE_PX = 20;

export interface ColumnDrag {
  /** Visible width when the drag began: 0 from closed. */
  from: number;
  /** The width it opens at. */
  open: number;
  finger: boolean;
}

export interface ColumnDragState {
  width: number;
  /** How far the column has slid out to the left, 0 or negative. */
  shift: number;
  /** What letting go now would do. */
  closes: boolean;
}

export function columnDragAt({ from, open, finger }: ColumnDrag, delta: number): ColumnDragState {
  const edge = from + delta;
  if (from === 0) {
    const width = Math.max(open, clampSidebarWidth(edge));
    return { width, shift: Math.max(-width, Math.min(0, edge - width)), closes: edge < open / 2 };
  }
  const width = clampSidebarWidth(edge);
  if (!finger) return { width, shift: 0, closes: width <= SIDEBAR_MIN_W && delta < -MOUSE_CLOSE_PX };
  return { width, shift: Math.max(-width, Math.min(0, edge - SIDEBAR_MIN_W)), closes: edge < SIDEBAR_MIN_W - CLOSE_PAST_PX };
}
