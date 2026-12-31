/**
 * The columns row's snap: on only while a HAND scrolls the row, held otherwise.
 *
 * The row is a `snap-x snap-mandatory` carousel of `snap-center` columns. Three
 * things move it that are not a hand scrolling it, and with the snap on they
 * move it by whole columns:
 *
 *  - the task drawer changing the row's width (see `useDrawerPresence`): the
 *    browser re-snapped to ANOTHER column, 56 px on open and 108 px on close;
 *  - dnd-kit's auto-scroll while a card is in hand near the row's edge. It
 *    scrolls a few pixels every 5 ms, and a mandatory snap turns each of those
 *    nudges into a jump to the next snap point: measured on WebKit with the
 *    pointer resting 44 px inside the edge and the row's scroll instant (reduced
 *    motion), scrollLeft went 0, 56, 768, 936 in three frames, so a card aimed
 *    at In Progress was dropped on Done (BOARD-18, red on Chromium). A
 *    smooth scroll on the row used to hide this by slowing each jump into an
 *    animation, which is not a fix: the snap still steals the pointer's column,
 *    only later.
 *  - the browser bringing a control into view (Tab onto a button of a column cut
 *    by the edge, a menu opened there): the row went to it and then snapped
 *    back to the column before, so the button left while it was being pressed.
 *    Measured on WebKit: 768 to 56 between a pointerdown and its pointerup,
 *    which made no click at all. That is why with a mouse the snap is off at
 *    rest, and off again once a hand's scroll has settled. Under a finger, or
 *    where a column is a whole slide (below `sm`), it is on until something
 *    holds it.
 *
 * With the snap held, a width change keeps `scrollLeft` and the auto-scroll
 * moves the row by the pixels it asks for. The snap comes back at the next
 * SCROLL gesture on the row (a sideways wheel, or a finger that MOVES on it), where a
 * re-snap is the carousel doing its job under a hand that is already
 * scrolling. A drop never gives it back: re-enabling it there would re-snap
 * the row under the card that just landed, and a click never does, because a
 * re-snap under a pointer that is about to press a card would move the card.
 *
 * A tap is a click too, which is why the finger counts at `touchmove` and not
 * at `touchstart`: every tap starts with a `touchstart`, and releasing there
 * re-snapped the row under the finger on the first tap after a drag (measured
 * on the WebKit phone viewport: held at 343, one tap, the row jumped to 253).
 *
 * And a finger that moves is not always scrolling the row: while it carries a
 * card, the card's source node stays in the row and every `touchmove` of the
 * drag bubbles through it. So no gesture releases the hold while `inHand` is
 * true, and the next finger that moves on the row afterwards is a scroll.
 *
 * The hold is an attribute on the row, not React state: it changes at every
 * scroll of a hand, and a state would draw the whole board again each time.
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react';

/** On the row: `held`, or `hand` while a hand scrolls it. Absent, the snap is what the screen says. */
const ATTRIBUTE = 'data-snap';
/** The row's snap: with a mouse on a wide screen it is on only under a hand, anywhere it is off while held. */
export const ROW_SNAP = 'snap-x snap-mandatory sm:pointer-fine:not-data-[snap=hand]:snap-none data-[snap=held]:snap-none';
/** A wheel's scroll, its glide and the snap that ends it are over when the row has been still this long. */
const SETTLED_MS = 200;

export interface RowSnapHold {
  /** Hold the snap until the next scroll gesture on the row. Stable. */
  hold: () => void;
}

export function useRowSnapHold(rowRef: RefObject<HTMLElement | null>, inHand: boolean): RowSnapHold {
  const state = useRef<'held' | 'hand' | null>(null);
  const carrying = useRef(inHand);
  const bound = useRef<HTMLElement | null>(null);
  const set = useCallback((next: 'held' | 'hand' | null) => {
    state.current = next;
    if (next) rowRef.current?.setAttribute(ATTRIBUTE, next); else rowRef.current?.removeAttribute(ATTRIBUTE);
  }, [rowRef]);
  const hold = useCallback(() => set('held'), [set]);

  // After every commit: the row comes and goes with the view and the loading.
  useEffect(() => {
    carrying.current = inHand;
    const row = rowRef.current;
    if (!row || bound.current === row) return;
    bound.current = row;
    set(state.current);
    let still: ReturnType<typeof setTimeout> | undefined;
    let wheel = false;
    const settle = () => {
      clearTimeout(still);
      if (wheel) still = setTimeout(() => { if (state.current === 'hand') set(null); }, SETTLED_MS);
    };
    // Counted from the wheel too: one that finds the row at its end moves nothing.
    const release = (byWheel: boolean) => { if (!carrying.current) { wheel = byWheel; set('hand'); settle(); } };
    row.addEventListener('wheel', (e) => { if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) release(true); }, { passive: true });
    row.addEventListener('touchmove', () => release(false), { passive: true });
    row.addEventListener('scroll', settle, { passive: true });
  });

  return { hold };
}
