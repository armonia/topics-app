/**
 * ON A PHONE «FOR YOU» OPENS ON THE COLUMN THAT HAS SOMETHING FOR THE PERSON (KANBAN-FOR-YOU-PHONE-01).
 *
 * There a column is a whole slide and the first one is Backlog, which «For you» mostly leaves empty: what waited for an
 * answer was three slides to the right, under «nothing for you here».
 *
 * The row is moved ONCE, before the paint, so nobody sees it travel. It is due when the board opens and when «For you» is
 * picked; cards that come later still find it due, until a finger, a wheel or a key says the person is already reading.
 * A board kept alive behind another screen is not opened again, so it stays on the column it was left on.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import type { WorkflowColumn } from '../../../../shared/workflow';
import type { BoardTask } from '../../lib/board';
import { splitReviewForPerson } from '../../lib/personWait';

/**
 * Review while a card there asks the person; else the last column with a card, from the right. Done comes after all the
 * others: with the finished cards shown it is nearly always full, and nothing in it waits.
 */
export function forYouColumn(columns: readonly WorkflowColumn[], byColumn: ReadonlyMap<string, readonly BoardTask[]>): string | null {
  const review = splitReviewForPerson(byColumn.get('review') ?? [], Date.now());
  if (review.yours.length > review.others.size && columns.some((c) => c.id === 'review')) return 'review';
  const full = columns.filter((c) => (byColumn.get(c.id)?.length ?? 0) > 0);
  return (full.filter((c) => c.base !== 'done').at(-1) ?? full.at(-1))?.id ?? null;
}

const HANDS = ['pointerdown', 'touchstart', 'wheel', 'keydown'] as const;

export function useForYouLanding({ rowRef, forYou, slides, column }: {
  rowRef: RefObject<HTMLElement | null>;
  /** The preset is on. */
  forYou: boolean;
  /** The columns are on screen side by side, on a phone. */
  slides: boolean;
  /** Where to land (`forYouColumn`); null while there is nothing to show. */
  column: string | null;
}): void {
  const due = useRef(true);
  const was = useRef(forYou);
  useEffect(() => {
    const touched = () => { due.current = false; };
    for (const type of HANDS) window.addEventListener(type, touched, { capture: true, passive: true });
    return () => { for (const type of HANDS) window.removeEventListener(type, touched, { capture: true }); };
  }, []);
  useLayoutEffect(() => {
    // The tap that picks «For you» came before this: it is what makes the landing due again.
    if (forYou && !was.current) due.current = true;
    was.current = forYou;
    const row = rowRef.current;
    if (!due.current || !forYou || !slides || !column || !row?.clientWidth) return;
    const slide = row.querySelector<HTMLElement>(`:scope > [data-testid="kanban-column-${CSS.escape(column)}"]`);
    if (!slide) return;
    due.current = false;
    const left = slide.getBoundingClientRect().left - row.getBoundingClientRect().left - (parseFloat(getComputedStyle(row).scrollPaddingLeft) || 0);
    // `instant`: from 640px up the row is `scroll-smooth`, and the board would open travelling.
    row.scrollBy({ left, behavior: 'instant' });
  }, [rowRef, forYou, slides, column]);
}
