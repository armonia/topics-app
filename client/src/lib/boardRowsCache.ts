/**
 * THE ROWS OF THE LAST BOARD YOU LOOKED AT, kept locally.
 *
 * A reload used to land on empty columns for as long as the feed took to
 * answer: measured on this machine, the kanban had nothing in it for 380 ms at
 * 390px and 510 ms at 1440px after `DOMContentLoaded`, then filled in one go.
 * The CLS was a clean zero - nothing MOVED, because there was nothing there -
 * which is exactly why a second number is measured next to it: a surface that
 * draws late is a surface the reader watches boot.
 *
 * The copy is a SEED, not an authority: the fetch leaves at the same moment and
 * overwrites it as soon as it answers, so a task moved from another window does
 * not stick. What the seed buys is the FIRST FRAME, drawn with the geometry the
 * reader left behind.
 *
 * The cap is per query, and it is about the viewport, not the truth: 200 rows
 * are more cards than any column can show, and the whole cross-project feed is
 * 1.4 MB - past the point where writing it back on every read costs more than
 * the flash it removes.
 *
 * Rows are not a size: on 25/12/2026 the copies of four boards held 2.9 MB of
 * a 5 MB quota, and the messages people queued no longer fitted. So the copies
 * also share ONE budget in characters: the boards looked at last stay, the
 * others leave.
 */
import type { BoardTask } from './board';
import { createThrottledLocalWriter, type ThrottledWriter } from './throttledLocalWrite';

const PREFIX = 'board-rows-cache:';
const MAX_ROWS = 200;

/**
 * All the copies together: 8% of the 5 MB quota in plain text (16% at two
 * bytes a character), and still dozens of cards for each of two boards.
 */
const BOARD_ROWS_CACHE_TOTAL_CHARS = 400_000;
/**
 * One board takes at most half. The cross-project feed is rewritten while any
 * board is open: with the whole budget each, the two would evict each other
 * every minute, and WebKit's journal pays for each rewrite.
 */
const BOARD_ROWS_CACHE_ENTRY_CHARS = BOARD_ROWS_CACHE_TOTAL_CHARS / 2;

/**
 * HOW OFTEN THE SEED MAY BE REWRITTEN: once a minute, after an immediate first
 * write.
 *
 * The 2 s window of the shared writer was not enough for this key. The rows
 * of a board change on every agent frame (tokens, time, checks progress), so
 * with agents at work every window carried a real change: measured on
 * 15/09/2026 in the desktop app's WebKit journal, `board-rows-cache:all` was
 * rewritten 289 times in 12 minutes, 363 KB each, 95% of the bytes of a
 * `localstorage.sqlite3-wal` that had reached 3.2 GB and grew by 11 MB a
 * minute. The copy only paints the first frame of the next load, and the
 * fetch overwrites it the moment it answers: a minute of lag costs nothing
 * anyone sees, and pagehide / document-hidden still flush the last state.
 */
export const BOARD_ROWS_CACHE_WINDOW_MS = 60_000;

/** One writer per query key, created on first use. */
const writers = new Map<string, ThrottledWriter>();

/**
 * The scopes this window read or received rows for, oldest first. Kept in
 * memory: a stored index would be one more write per write. A copy this window
 * has never used counts as the oldest.
 */
const recentScopes = new Set<string>();

function touchScope(scope: string): void {
  recentScopes.delete(scope);
  recentScopes.add(scope);
}

interface Copy { scope: string; chars: number }

/**
 * Every stored copy, last used first; among the never used ones, the smallest
 * first. `incoming` takes the place of the stored copy of its board.
 */
function copiesByUse(incoming?: Copy): Copy[] {
  const out: Copy[] = incoming ? [incoming] : [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(PREFIX)) continue;
    const scope = key.slice(PREFIX.length);
    if (scope !== incoming?.scope) out.push({ scope, chars: localStorage.getItem(key)?.length ?? 0 });
  }
  const oldestFirst = [...recentScopes]; // a scope never used is at -1, older than all
  return out.sort((a, b) => oldestFirst.indexOf(b.scope) - oldestFirst.indexOf(a.scope) || a.chars - b.chars);
}

/** Removes a copy, and the delayed write that would bring it back. */
function dropCopy(scope: string): void {
  localStorage.removeItem(boardRowsCacheKey(scope));
  writers.get(scope)?.discard();
}

/**
 * Brings the copies under the budget, counting `incoming` as already written.
 * Returns whether `incoming` is among those that stay: a delayed write of a
 * board left long ago must not push out the one on screen.
 */
function fitBudget(incoming?: Copy): boolean {
  let left = BOARD_ROWS_CACHE_TOTAL_CHARS;
  let stays = true;
  for (const { scope, chars } of copiesByUse(incoming)) {
    const size = Math.min(chars, BOARD_ROWS_CACHE_ENTRY_CHARS);
    if (size <= left) {
      left -= size;
      continue;
    }
    dropCopy(scope);
    if (scope === incoming?.scope) stays = false;
  }
  return stays;
}

/**
 * Applies the budget to what an older build already stored. Run once at
 * startup, after the boards on screen have read their copy.
 */
export function pruneBoardRowsCaches(): void {
  try {
    fitBudget();
    for (const { scope, chars } of copiesByUse()) {
      if (chars <= BOARD_ROWS_CACHE_ENTRY_CHARS) continue;
      const rows = parseRows(localStorage.getItem(boardRowsCacheKey(scope)));
      if (rows) localStorage.setItem(boardRowsCacheKey(scope), serializeBoardRowsCache(rows));
      else dropCopy(scope);
    }
  } catch {
    /* no localStorage: nothing to prune */
  }
}

/** Frees at least `targetChars` if the copies hold that much, the oldest first. Returns what it freed. */
export function evictBoardRowsCaches(targetChars: number): number {
  let freed = 0;
  try {
    for (const { scope, chars } of copiesByUse().reverse()) {
      if (freed >= targetChars) break;
      dropCopy(scope);
      freed += chars;
    }
  } catch {
    /* storage denied: nothing more to free */
  }
  return freed;
}

function boardRowsCacheWriter(scope: string): ThrottledWriter {
  let writer = writers.get(scope);
  if (!writer) {
    writer = createThrottledLocalWriter({
      key: boardRowsCacheKey(scope),
      debounceMs: BOARD_ROWS_CACHE_WINDOW_MS,
      firstWriteImmediate: true,
      beforeWrite: (value) => fitBudget({ scope, chars: value.length }),
    });
    writers.set(scope, writer);
  }
  return writer;
}

/** The identity of a query, so two boards never read each other's rows. */
export function boardRowsCacheKey(scope: string): string {
  return PREFIX + scope;
}

export function readBoardRowsCache(scope: string): readonly BoardTask[] | null {
  touchScope(scope);
  try {
    return parseRows(localStorage.getItem(boardRowsCacheKey(scope)));
  } catch {
    return null;
  }
}

function parseRows(raw: string | null): readonly BoardTask[] | null {
  try {
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    // A cache written by an older shape must not enter the store: one field
    // check is enough to tell rows from whatever else ended up under the key.
    const rows = parsed.filter(
      (r): r is BoardTask =>
        !!r && typeof r === 'object' && typeof (r as BoardTask).id === 'string' && typeof (r as BoardTask).status === 'string',
    );
    return rows.length ? rows : null;
  } catch {
    return null;
  }
}

export function writeBoardRowsCache(scope: string, rows: readonly BoardTask[]): void {
  touchScope(scope);
  // Quota and private mode are swallowed by the writer: the seed is an
  // optimisation, never a requirement.
  boardRowsCacheWriter(scope).write(() => serializeBoardRowsCache(rows));
}

/** The first rows, as many as fit one board's share. */
function serializeBoardRowsCache(rows: readonly BoardTask[]): string {
  const all = JSON.stringify(rows.slice(0, MAX_ROWS));
  if (all.length <= BOARD_ROWS_CACHE_ENTRY_CHARS) return all;
  const kept: string[] = [];
  let chars = 2; // the brackets
  for (const row of rows.slice(0, MAX_ROWS)) {
    const text = JSON.stringify(row);
    chars += text.length + 1;
    if (chars > BOARD_ROWS_CACHE_ENTRY_CHARS) break;
    kept.push(text);
  }
  return `[${kept.join(',')}]`;
}
