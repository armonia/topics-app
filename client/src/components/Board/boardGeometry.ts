/**
 * The board's GEOMETRY, shared by the real columns and by the skeleton that
 * stands in for them while the board chunk and its first read are on the way.
 *
 * It lives in its own light module on purpose: the skeleton is rendered by
 * `LazyPane` in the main bundle, BEFORE the board chunk exists, so it cannot
 * import `Card.tsx` without pulling the whole board into the first load. And
 * the numbers cannot be copied either: a skeleton column 4 px narrower than the
 * real one is not a skeleton, it is a layout shift scheduled for later. One
 * source, two readers.
 */

/** Where the board's grid/list preference is kept (a per-viewer choice). */
export const BOARD_LAYOUT_STORAGE_KEY = 'topics.board.layout';

export type BoardLayout = 'grid' | 'list';

/**
 * A column's width, as a RANGE (see the long note above `widthCls` in
 * `Card.tsx` for why each number is what it is): `basis` is the floor, `grow`
 * spends leftover room, `max-w` is the reading ceiling. Review is roomier, and
 * roomier still when it holds work. Below `sm` every column is one whole
 * slide (`basis-full`), the phone's one-column-at-a-time board of the
 * approved mockup (hub-smistamento, board.html): a peek of the neighbours
 * left a working column floating between two cut-off edges.
 *
 * REVIEW IS WHOLE as soon as the board can hold the four columns (KANBAN-REVIEW-WHOLE-01).
 * From 63.25rem of board (a 1280 window with the sidebar open) the floors give way
 * before the row scrolls: a working column is worth `--work-col` (`BOARD_FRAME`),
 * Review what is left, up to its usual basis. 63.25rem is 3 x 14.5 + 16 + the gaps
 * and the end room (3.75rem): below it the four cannot fit, so the row scrolls and
 * the comfortable widths come back. The query is on the BOARD: not on the window,
 * because the sidebar is what eats the room, and not on the row, because an open
 * card narrows the row and the columns must not move under it (PANELOAD-01).
 * Up to 90rem Review also takes most of the room an empty column leaves.
 */
export const COLUMN_WIDTH = {
  list: 'mx-auto w-full max-w-3xl',
  working: 'min-w-0 grow basis-full sm:basis-72 max-w-[26rem] @min-[63.25rem]/board:basis-(--work-col)',
  reviewWithWork: 'min-w-0 grow basis-full sm:basis-[24rem] max-w-[36rem] lg:basis-[35rem] lg:max-w-[44rem] @min-[63.25rem]/board:basis-[clamp(16rem,calc(100cqw-3.75rem-3*var(--work-col)),35rem)] @min-[63.25rem]/board:@max-[90rem]/board:grow-3',
  review: 'min-w-0 grow basis-full sm:basis-[22rem] max-w-[34rem] lg:basis-[32rem] lg:max-w-[44rem] @min-[63.25rem]/board:basis-[clamp(16rem,calc(100cqw-3.75rem-3*var(--work-col)),32rem)] @min-[63.25rem]/board:@max-[90rem]/board:grow-3',
  // An empty column of «For you»: its head alone, one finger wide. Never on a
  // phone, where a column is a whole slide.
  folded: 'basis-11 grow-0',
  // Only a folded «Waiting» in it: its name, its number and the squares, and the room goes to the others.
  waiting: 'min-w-0 grow basis-full max-w-[26rem] sm:grow-0 sm:basis-36',
} as const;

/**
 * The board's outer box, in the board and in the skeleton. It is the container the
 * columns measure to share the width: `--work-col` is a working column, 22.5% of the
 * board between 14.5rem and its usual 18rem, in whole pixels so the end room is exact.
 */
export const BOARD_FRAME = 'relative flex flex-col overflow-hidden @container/board [--work-col:clamp(14.5rem,round(down,22.5cqw,1px),18rem)]';

export function columnWidthClass(layout: BoardLayout, isReview: boolean, reviewHasWork: boolean): string {
  if (layout === 'list') return COLUMN_WIDTH.list;
  if (reviewHasWork) return COLUMN_WIDTH.reviewWithWork;
  return isReview ? COLUMN_WIDTH.review : COLUMN_WIDTH.working;
}

/** The slide whose middle is nearest to the middle of the row. */
export function nearestSlide(slides: readonly { id: string; left: number; width: number }[], row: { left: number; width: number }): string | null {
  const middle = row.left + row.width / 2;
  let best: { id: string; far: number } | null = null;
  for (const s of slides) {
    const far = Math.abs(s.left + s.width / 2 - middle);
    if (!best || far < best.far) best = { id: s.id, far };
  }
  return best?.id ?? null;
}

/** On an ultrawide board the reading ceiling of a column would leave a third of the open tile empty: there its columns share the whole tile. */
export const OPEN_TILE_COLUMNS = '@min-[120rem]/board:[&_[data-lane-column]]:max-w-none';

/** The column frame, minus the width: the same box in the board and in the skeleton. */
export const COLUMN_FRAME = 'flex flex-col rounded-lg border border-app-border bg-black/5 dark:bg-white/5';

/** The frame of a column with no cards: the same box (border width included, so nothing shifts), no line and no fill. */
export const COLUMN_FRAME_BARE = 'flex flex-col rounded-lg border border-transparent';

/** The class a row carries while it fades its edges (the `scroll-edge-fade` utility in index.css, a mask). */
export const SOFT_EDGE_CLASS = 'scroll-edge-fade';

/**
 * The room a sideways-scrolling row of columns keeps, in ONE place for the
 * board's row and the rows inside the project lanes.
 *
 *  - `px-*`: the room at each end, the same as the page's own side padding, so
 *    the first column lines up with the headers above it. `scroll-px-*` repeats
 *    it as scroll padding: a column brought into view by `scrollIntoView` stops
 *    that far from the edge instead of flush against it.
 *  - `pb-4`: the band the overlay scrollbar owns. macOS draws the horizontal
 *    scrollbar over the BOTTOM of the scroller's padding box and takes no layout
 *    space (`offsetHeight - clientHeight` is 0), and it widens under the pointer;
 *    the columns end above that band, so the scrollbar never paints over a card.
 *    A lane row used to carry 4px, the board's row 12px: both too little.
 *  - `scroll-edge-fade`: while content is hidden past an edge, that edge fades
 *    out (static, no transition) instead of slicing a column against the window.
 *    The attributes it reads come from `trackScrollEdges`; `--edge-room` is the
 *    width it fades, the same as the padding it sits on.
 *
 * Why the end room is padding and not a spacer: padding-end is part of the
 * scrollable area of a flex scroller on the engines measured
 * (tests/e2e/board-columns-scroll-edges.spec.ts, KANBAN-122).
 */
const COLUMNS_ROW_ROOM = `${SOFT_EDGE_CLASS} px-2 pb-6 sm:pb-4 scroll-px-2 [--edge-room:0.5rem] sm:px-3 sm:scroll-px-3 sm:[--edge-room:0.75rem]`;

/** The columns row in the kanban grid (snap classes are added by the board). */
export const COLUMNS_ROW_GRID = `under-chrome-pad flex h-full min-w-0 gap-2 overflow-x-auto pt-3 sm:gap-3 ${COLUMNS_ROW_ROOM}`;

/**
 * The columns row inside a project lane. It reaches the page edge (the negative
 * margin undoes the list's side padding) so the columns scroll under the same
 * window edge as the board's row, and its own padding gives the first column the
 * lane header's left edge back.
 */
export const COLUMNS_LANE_ROW = `flex min-w-0 gap-2 overflow-x-auto -mx-2 sm:-mx-3 sm:gap-3 ${COLUMNS_ROW_ROOM}`;

/** The columns stack in the list view. */
export const COLUMNS_ROW_LIST = 'scroll-under-chrome under-chrome-scroll under-chrome-pad flex h-full min-w-0 flex-col gap-2 overflow-y-auto px-2 pt-3 pb-36 max-md:scrollbar-standard sm:px-3';

/** The gap between the tiles of the board at a glance, and their floors: a project's name and its count on one line, a version's title and its date. */
export const TILE_GAP = 8;
export const PROJECT_TILE_MIN = 196;
/** Past this many tiles in a row they get wider instead: on an ultrawide window the squares use the room. */
export const PROJECT_TILES_MAX = 10;
export const VERSION_TILE_MIN = 300;

/** The board at a glance: one page of tiles, ending above the composer that floats over it (`columnClearance.ts`). */
export const COLUMNS_ROW_OVERVIEW = 'scroll-under-chrome under-chrome-scroll under-chrome-pad flex h-full min-w-0 flex-col overflow-y-auto overflow-x-hidden px-2 pb-[max(var(--board-bottom-clear,6rem),calc(var(--mobile-band-own-h,0px)+1rem))] max-md:scrollbar-standard sm:px-3';

/** Where the board's grouping preference is kept: one flat board, or one lane per project. */
export const BOARD_GROUP_BY_STORAGE_KEY = 'topics.board.groupBy';
/** Whether the reader asked to see the Done column; hidden unless this says 'true'. */
export const BOARD_SHOW_DONE_STORAGE_KEY = 'topics.board.showDone';
/** The projects whose lane (and Plan tile) the reader folded, as a JSON array of project ids. */
export const BOARD_COLLAPSED_PROJECTS_STORAGE_KEY = 'topics.board.collapsedProjects';

/** What cards can be grouped by. `none` = flat. */
export const GROUP_KEYS = ['none', 'project', 'status', 'assignee', 'owner', 'priority', 'area'] as const;
export type BoardGroupBy = (typeof GROUP_KEYS)[number];
/** Where the second grouping level («then by») is kept. */
export const BOARD_THEN_BY_STORAGE_KEY = 'topics.board.thenBy';

export function parseGroupKey(raw: string | null | undefined): BoardGroupBy {
  // `closer` was the grouping before `owner` replaced it: a stored choice keeps working.
  if (raw === 'closer') return 'owner';
  return (GROUP_KEYS as readonly string[]).includes(raw ?? '') ? (raw as BoardGroupBy) : 'none';
}

/**
 * A view preference is kept PER BOARD (`<key>:<boardId>`); a board that never
 * chose reads the old board-less key, so nobody loses the choice made before.
 */
export function boardStorageKey(key: string, boardId: string): string {
  return `${key}:${boardId}`;
}

export function readStoredForBoard(key: string, boardId: string): string | null {
  try { return localStorage.getItem(boardStorageKey(key, boardId)) ?? localStorage.getItem(key); }
  catch { return null; }
}
/** How much of each card is drawn, from the least to the most: the slider's stops. */
export const BOARD_DENSITIES = ['title', 'compact', 'full'] as const;
export type BoardDensity = (typeof BOARD_DENSITIES)[number];
/** Where the reader's density is kept, per board; nothing stored = the view's default. */
export const BOARD_DENSITY_STORAGE_KEY = 'topics.board.density';
/** Where the «columns» choice (separate or one merged column) is kept, per board; see `columnsMode.ts`. */
export const BOARD_COLUMNS_STORAGE_KEY = 'topics.board.columns';

export function parseBoardDensity(raw: string | null | undefined): BoardDensity | null {
  return (BOARD_DENSITIES as readonly string[]).includes(raw ?? '') ? (raw as BoardDensity) : null;
}

/** The stored grouping, defaulting to the flat board. */
export function readBoardGroupBy(boardId = 'all'): BoardGroupBy {
  return parseGroupKey(readStoredForBoard(BOARD_GROUP_BY_STORAGE_KEY, boardId));
}

/** The stored second level, defaulting to none. */
export function readBoardThenBy(boardId = 'all'): BoardGroupBy {
  return parseGroupKey(readStoredForBoard(BOARD_THEN_BY_STORAGE_KEY, boardId));
}

/** The stored Done choice, defaulting to hidden. */
export function readBoardShowDone(): boolean {
  try { return localStorage.getItem(BOARD_SHOW_DONE_STORAGE_KEY) === 'true'; }
  catch { return false; }
}

/** Saves one view preference; private mode or a full quota only loses the memory, never the view. */
export function writeBoardPreference(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* best effort */ }
}

/** The folded projects. Anything that is not an array of strings reads as «none folded». */
export function readCollapsedProjects(): Set<string> {
  try {
    const raw = localStorage.getItem(BOARD_COLLAPSED_PROJECTS_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []);
  } catch { return new Set(); }
}

export function writeCollapsedProjects(ids: ReadonlySet<string>): void {
  writeBoardPreference(BOARD_COLLAPSED_PROJECTS_STORAGE_KEY, JSON.stringify([...ids].sort()));
}
