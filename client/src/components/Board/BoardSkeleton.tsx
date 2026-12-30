/**
 * The board while it is not there yet: the lazy chunk on its way (`LazyPane
 * kind="board"`) and then the first read (`KanbanBoardPane` with `loading`).
 *
 * The fluidity audit (panes:F7) measured a 16 px ring centred in an empty pane
 * for 120-300 ms, then the whole board in one commit. This draws the shape that
 * is coming instead: the toolbar strip and the five columns, with the SAME row
 * and column classes the board uses (`boardGeometry.ts`), so the real columns
 * land exactly where their placeholders stood and the board's own `reveal-in`
 * fade is the only change on screen. It is drawn at the stop, in the view and
 * with the columns this board was left at, all read from the device: a reload
 * never shows one shape and then another.
 *
 * Kept free of anything heavy: it is in the main bundle, rendered before the
 * board chunk exists.
 */
import { TASK_STATUSES } from '../../lib/board';
import {
  BOARD_DENSITY_STORAGE_KEY, BOARD_FRAME, BOARD_LAYOUT_STORAGE_KEY, boardStorageKey, COLUMN_FRAME, COLUMNS_ROW_GRID, COLUMNS_ROW_LIST, COLUMNS_ROW_OVERVIEW,
  columnWidthClass, parseBoardDensity, PROJECT_TILE_MIN, PROJECT_TILES_MAX, readBoardShowDone, readStoredForBoard, TILE_GAP, VERSION_TILE_MIN, type BoardDensity,
} from './boardGeometry';
import { readOverview, type BoardOverviewLevel } from './boardZoom';

/** The theme-agnostic lift used by every skeleton bar (see `Shared/Skeleton`). */
const BAR = 'rounded bg-black/10 dark:bg-white/10';

/** Placeholder cards per column, in board order: a plausible, fixed shape. */
const CARDS_PER_COLUMN = [2, 3, 2, 2, 3];
/** Title widths (%), cycled so the placeholders do not look stamped. */
const TITLE_WIDTHS = [78, 62, 86, 70, 54];

function readDensity(boardId: string): BoardDensity {
  try { return parseBoardDensity(localStorage.getItem(boardStorageKey(BOARD_DENSITY_STORAGE_KEY, boardId))) ?? 'full'; }
  catch { return 'full'; }
}

/** `boardId`: `all` for the general board, a project's own id otherwise. */
export function BoardSkeleton({ boardId }: { boardId: string }) {
  const stored = readStoredForBoard(BOARD_LAYOUT_STORAGE_KEY, boardId);
  const view = stored === 'list' ? 'list' : 'grid';
  const columns = stored !== 'table' && stored !== 'plan' && stored !== 'workflow';
  const overview = columns ? readOverview(boardId, boardId === 'all') : null;
  const density = readDensity(boardId);
  const statuses = readBoardShowDone() ? TASK_STATUSES : TASK_STATUSES.filter((s) => s !== 'done');
  return (
    <div data-testid="board-skeleton" aria-hidden="true" className={BOARD_FRAME}>
      {/* The toolbar row: same padding as `board-toolbar`, and its controls are
          as tall as `TOOLBAR_CONTROL_H` (24 px with a mouse, 44 under a finger),
          so the strip is 36 or 52 px like the real one and the columns do not
          jump down when the board replaces it on a phone. */}
      <div className="flex shrink-0 items-center gap-1 px-2 py-1.5 coarse:py-1">
        <div className={`h-6 w-60 max-md:w-auto max-md:grow coarse:h-11 ${BAR} animate-pulse`} />
        <div className={`h-6 w-24 max-md:w-11 coarse:h-11 ${BAR} animate-pulse`} />
      </div>
      {/* The row of the origin filters and the zoom: same padding as the real one, as tall as its tallest control
          (28 px with a mouse, 44 under a finger), so the columns do not jump. Below 1280 the filters are in a sheet
          and the zoom has the row to itself. */}
      {columns && <div className="flex shrink-0 items-center justify-between px-2 pt-0.5 pb-1.5 xl:py-1">
        <div className={`h-7 w-64 coarse:h-11 max-xl:hidden ${BAR} animate-pulse`} />
        <div className={`h-7 w-80 coarse:h-11 max-xl:w-full ${BAR} animate-pulse`} />
      </div>}
      <div className="flex min-h-0 flex-1">
        <div className="relative flex min-w-0 flex-1 flex-col">
          {overview ? <TilesSkeleton level={overview} /> : <div className={view === 'list' ? COLUMNS_ROW_LIST : COLUMNS_ROW_GRID}>
            {statuses.map((status, i) => (
              <div
                key={status}
                data-testid={`board-skeleton-column-${status}`}
                className={`${COLUMN_FRAME} ${columnWidthClass(view, status === 'review', status === 'review')} ${view === 'list' ? '' : 'shrink-0'}`}
              >
                {/* Header: `px-3 py-2` around a 16 px line, as in `Column`. */}
                <div className="flex items-center justify-between px-3 py-2">
                  <div className={`h-4 w-24 ${BAR} animate-pulse`} />
                  <div className={`h-4 w-5 ${BAR} animate-pulse`} />
                </div>
                <div className={`flex-1 px-2 pt-1.5 ${density === 'title' ? 'space-y-1' : 'space-y-2'}`}>
                  {Array.from({ length: CARDS_PER_COLUMN[i % CARDS_PER_COLUMN.length]! * (density === 'title' ? 3 : 1) }).map((_, k) => (density === 'title' ? (
                    <div key={k} className="flex items-center gap-2 rounded-md border border-app-border px-2 py-2 animate-pulse">
                      <div className={`h-2.5 w-2.5 shrink-0 ${BAR}`} />
                      <div className={`h-2.5 ${BAR}`} style={{ width: `${TITLE_WIDTHS[(i + k) % TITLE_WIDTHS.length]}%` }} />
                    </div>
                  ) : (
                    <div key={k} className={`rounded-md border border-app-border animate-pulse ${density === 'compact' ? 'px-2 py-1.5' : 'p-2.5'}`}>
                      <div className={`h-2.5 w-16 ${BAR}`} />
                      <div className={`mt-2 h-3.5 ${BAR}`} style={{ width: `${TITLE_WIDTHS[(i + k) % TITLE_WIDTHS.length]}%` }} />
                      <div className={`mt-3 h-2.5 w-10 ${BAR} ml-auto`} />
                    </div>
                  )))}
                </div>
              </div>
            ))}
          </div>}
        </div>
      </div>
    </div>
  );
}

/** Squares per tile, cycled. */
const SQUARES = [9, 4, 12, 2, 6, 3, 8];

/** The board at a glance: the legend, then a tile per project (or per project's versions) at the real widths. */
function TilesSkeleton({ level }: { level: BoardOverviewLevel }) {
  const versions = level === 'versions';
  return (
    <div data-testid="board-skeleton-tiles" data-level={level} className={COLUMNS_ROW_OVERVIEW}>
      <div className={`mb-2 h-4 w-56 shrink-0 ${BAR}`} />
      {/* ONE pulse for the whole field: a pulse per tile is a layer per tile, and WebKit spent its frames on them. */}
      <div className="grid animate-pulse gap-2 max-sm:data-[level=projects]:!grid-cols-2" data-level={level} style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${versions ? `min(100%, ${VERSION_TILE_MIN}px)` : `max(${PROJECT_TILE_MIN}px, calc((100% - ${(PROJECT_TILES_MAX - 1) * TILE_GAP}px) / ${PROJECT_TILES_MAX}))`}, 1fr))` }}>
        {Array.from({ length: versions ? 9 : 24 }).map((_, i) => (
          <div key={i} className="rounded border border-app-border bg-surface p-2.5">
            <div className={`h-3 ${BAR}`} style={{ width: `${TITLE_WIDTHS[i % TITLE_WIDTHS.length]! - 20}%` }} />
            {Array.from({ length: versions ? 3 : 1 }).map((_, k) => (
              <div key={k} className={versions ? 'mt-4' : 'mt-2.5'}>
                {versions && <div className={`mb-2 h-2.5 w-3/5 ${BAR}`} />}
                <div className="flex flex-wrap gap-0.75">{Array.from({ length: SQUARES[(i + k) % SQUARES.length]! }).map((_, n) => <span key={n} className="h-3 w-3 rounded-xs bg-black/10 dark:bg-white/10" />)}</div>
              </div>
            ))}
            {!versions && <div className={`mt-2.5 h-2.5 w-12 ${BAR}`} />}
          </div>
        ))}
      </div>
    </div>
  );
}
