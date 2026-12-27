import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';

/** The field's floor from `sm` up (`sm:min-w-28`). */
const FIELD_MIN = 112;
/** The widest a field with something in it grows. */
const FIELD_MAX = 384;

interface RowWidths {
  /** What the search and the project filter have between them, gaps taken away. */
  room: number;
  /** The project filter with its button alone, and with its first project beside it. */
  picker: number;
  pickerWithFirst: number;
  /** The field with each of its two hints whole. */
  long: number;
  short: number;
}

/**
 * WHO GIVES WAY WHEN THE BAR IS FULL. A hint is a help, a project filter is a command with its number, so the first
 * filter comes before the long hint; the short hint is there for that. The other filters come after both. Where not
 * even the short one leaves room for a filter, the filter is in the menu anyway and the long hint may come back.
 */
export function fitSearch({ room, picker, pickerWithFirst, long, short }: RowWidths): { hint: 'long' | 'short'; empty: number; filled: number } {
  const floor = Math.max(FIELD_MIN, short);
  const beside = room - pickerWithFirst;
  const alone = room - picker;
  const hint = beside >= long || (beside < floor && alone >= long) ? 'long' : 'short';
  const most = beside >= floor ? beside : alone;
  return { hint, empty: hint === 'long' ? long : floor, filled: Math.max(floor, Math.min(FIELD_MAX, Math.floor(most))) };
}

/** The words the bar can do without, most first: none folded, the views' names, the orchestrator's name too. */
export const FOLDS = ['none', 'views', 'all'] as const;
export type Fold = (typeof FOLDS)[number];

/**
 * THE WORDS GIVE WAY BEFORE THE FIRST PROJECT FILTER. `measure` reads the row with that fold on. A view and the
 * orchestrator keep their icon, their tooltip and their accessible name; a filter pushed into the menu keeps nothing in
 * the row. The views' names come after the long hint too, so widening the window never takes the hint back. When no fold
 * makes the room for a filter, folding further would only cost words.
 */
export function fitBar(measure: (fold: Fold) => RowWidths): { fold: Fold } & ReturnType<typeof fitSearch> {
  const holds = (w: RowWidths, hint: number) => w.room - w.pickerWithFirst >= hint;
  const all = measure('none');
  if (holds(all, all.long)) return { fold: 'none', ...fitSearch(all) };
  const views = measure('views');
  if (holds(views, Math.max(FIELD_MIN, views.short))) return { fold: 'views', ...fitSearch(views) };
  const bare = measure('all');
  if (holds(bare, Math.max(FIELD_MIN, bare.short))) return { fold: 'all', ...fitSearch(bare) };
  return { fold: 'views', ...fitSearch(views) };
}

const px = (...values: string[]) => values.reduce((sum, v) => sum + (parseFloat(v) || 0), 0);

const BAR = '[data-testid="board-toolbar"]';

/** The widths as the row draws them now, words included: the same hint asks 177px in one font and 201 in another. */
function readRow(row: HTMLElement): RowWidths | null {
  const field = row.querySelector<HTMLElement>('[data-testid="filter-token-field"]');
  const glass = field?.querySelector('svg');
  const [long, short] = row.querySelectorAll<HTMLElement>('[data-search-hint]');
  if (!field || !glass || !long || !short) return null;
  const f = getComputedStyle(field);
  // One more: `offsetWidth` rounds, and half a pixel short cuts the last letter.
  const around = px(f.paddingLeft, f.paddingRight, f.columnGap, getComputedStyle(glass).width) + 1;
  const gap = px(getComputedStyle(row).columnGap);
  const reset = row.querySelector<HTMLElement>('[data-testid="filter-reset"]');
  const host = row.querySelector<HTMLElement>('[data-testid="project-filter"]');
  const button = host?.querySelector<HTMLElement>('[data-testid="filter-project-chip"]');
  const first = host?.querySelector<HTMLElement>('[data-testid^="project-filter-chip-"]');
  let picker = 0;
  let pickerWithFirst = 0;
  if (host && button) {
    const h = getComputedStyle(host);
    picker = px(h.paddingLeft, h.paddingRight, h.columnGap) + button.offsetWidth;
    pickerWithFirst = picker + (first ? first.offsetWidth + 1 : 0);
  }
  // A bar that overflows gives the row more than the window has.
  const bar = row.closest<HTMLElement>(BAR);
  const over = bar ? Math.max(0, bar.scrollWidth - bar.clientWidth) : 0;
  return {
    room: row.clientWidth - over - (reset ? reset.offsetWidth + gap : 0) - (host ? gap : 0),
    picker, pickerWithFirst,
    long: Math.ceil(long.offsetWidth + around), short: Math.ceil(short.offsetWidth + around),
  };
}

/**
 * Which hint the search shows and how wide it may be, from the row's real widths. Read before the first paint, then by
 * an observer that commits in the same frame (`flushSync`): a hint is never painted cut, nor the wrong one for a frame.
 * The folded words are an attribute on the bar (`data-fold`), not state: they belong to the bar's other controls, and
 * the board would redraw all its cards for them.
 *
 * `parts` changes when the row gains or loses a piece (the reset, the project filter), so the observer finds it.
 */
export function useSearchRoom(rowRef: RefObject<HTMLElement | null>, parts: string) {
  const [fit, setFit] = useState<ReturnType<typeof fitSearch>>({ hint: 'long', empty: 240, filled: FIELD_MAX });
  const shown = useRef(fit);
  const read = useCallback((commit: (apply: () => void) => void) => {
    const row = rowRef.current;
    if (!row || !readRow(row)) return;
    const bar = row.closest<HTMLElement>(BAR);
    const wear = (fold: Fold) => { if (bar) { if (fold === 'none') delete bar.dataset.fold; else bar.dataset.fold = fold; } };
    const next = fitBar((fold) => { wear(fold); return readRow(row)!; });
    wear(next.fold);
    const now = shown.current;
    if (next.hint === now.hint && next.empty === now.empty && next.filled === now.filled) return;
    shown.current = next;
    commit(() => setFit(next));
  }, [rowRef]);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    read((apply) => apply());
    const ro = new ResizeObserver(() => read(flushSync));
    ro.observe(row);
    // The words (a late font, another language), the button (a project picked), the filters (a name, a number).
    row.querySelectorAll('[data-search-hint], [data-testid="filter-project-chip"], [data-testid^="project-filter-chip-"]').forEach((el) => ro.observe(el));
    return () => ro.disconnect();
  }, [rowRef, read, parts]);
  return fit;
}
