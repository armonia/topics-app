/**
 * Where a card lands: the flash on a column change, Done scrolled into view, and
 * a card just created brought on screen clear of the floating composer.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { BoardTask, TaskStatus } from '../../lib/board';
import { COLUMN_FLASH_MS, landedInColumn, statusSnapshot } from '../../lib/columnFlash';
import { roomUnderBar } from '../../lib/contentUnderBar';
import { scrollDelta } from '../../lib/scrollDelta';
import { CREATED_FLASH_MS } from './constants';

export function useBoardLanding({
  tasks, columnsScrollRef, scrollTarget, setScrollTarget, keepClearRef,
}: {
  tasks: readonly BoardTask[];
  columnsScrollRef: RefObject<HTMLDivElement | null>;
  scrollTarget: string | null;
  setScrollTarget: (taskId: string | null) => void;
  keepClearRef: RefObject<(() => void) | null>;
}) {
  // The cards that just changed COLUMN, and where they arrived: the flash takes
  // that column's colour, so the destination is needed, not only the list. It
  // reads `tasks` (the raw list), not `byStatus`: an active filter can hide the
  // card, and the flash must not depend on what is being looked at. When the
  // card reappears the flash is already spent, which is right, but the
  // transition stays recorded once.
  //
  // It holds for EVERY way of moving, because none passes through here directly:
  // drag, approval from the drawer, an agent delivering and another device all
  // end in the same refetch. The comparison is with the previous state (see
  // `lib/columnFlash`), not with how fresh a date is.
  const [justMoved, setJustMoved] = useState<Map<string, TaskStatus>>(() => new Map());
  const prevStatusRef = useRef<Map<string, TaskStatus> | null>(null);
  const flashTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const landed = landedInColumn(prevStatusRef.current, tasks);
    prevStatusRef.current = statusSnapshot(tasks);
    if (landed.size === 0) return;
    setJustMoved((prev) => {
      const next = new Map(prev);
      // Two passages in under 2.4 s (todo → in progress → review, a fast
      // agent): the LAST wins, rightly, since the colour shown is that of the
      // column the card is in now, not of the one it left again.
      for (const [id, status] of landed) next.set(id, status);
      return next;
    });
    for (const [id] of landed) {
      clearTimeout(flashTimers.current.get(id));
      flashTimers.current.set(id, setTimeout(() => {
        flashTimers.current.delete(id);
        setJustMoved((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Map(prev);
          next.delete(id);
          return next;
        });
      }, COLUMN_FLASH_MS));
    }
  }, [tasks]);
  // Unmounting the pane with a flash on would leave timers calling setState on a
  // component that is gone.
  useEffect(() => {
    const timers = flashTimers.current;
    return () => { for (const t of timers.values()) clearTimeout(t); timers.clear(); };
  }, []);

  // …and bring Done WHERE ONE IS LOOKING. The flash alone was not enough: in the
  // normal layout (sidebar plus five columns, with Review wider than the others)
  // Done sits past the right edge. Measured: at 1600×900 the right edge of the
  // card just closed fell at 2195px, almost 600 outside the window. The card
  // arrived, flashed and faded without anyone seeing it.
  //
  // The columns row is scrolled by its OWN `scrollLeft`, never
  // `element.scrollIntoView()`: its automatic walk up the ancestors can leave
  // this (horizontal) concern and drag a vertical ancestor with it (see the note
  // on the selection effect in `KanbanBoardPane`).
  //
  // Only for DONE, even now that the flash holds for every column: the other
  // passages are almost always done by the viewer's own hand (a drag ends where
  // the eye already is), while closing is done from a button and the column the
  // card lands in is across the board. Chasing every transition would mean
  // tearing away the column being read on every agent event.
  useEffect(() => {
    if (![...justMoved.values()].includes('done')) return;
    // rAF: the effect runs in the same commit the card enters the column, and
    // Done's rectangle has to be measured after layout.
    const frame = requestAnimationFrame(() => {
      const container = columnsScrollRef.current;
      const col = container?.querySelector('[data-testid="kanban-column-done"]');
      if (!container || !col) return;
      const cRect = container.getBoundingClientRect();
      const dRect = col.getBoundingClientRect();
      if (dRect.left >= cRect.left && dRect.right <= cRect.right) return; // already in view
      container.scrollBy({ left: dRect.right - cRect.right, behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [justMoved, columnsScrollRef]);

  // …and the same at the other end: the card just created must be BROUGHT ON
  // SCREEN. For a birth the flash alone is even less enough than for a closing:
  // a new task takes `kanban_order = max + 1`, so it lands at the BOTTOM of the
  // column, which on a full column is already outside the scrollable body; and if
  // the destination column is itself past the row's edge, the card is born,
  // flashes and fades in a piece of DOM nobody is looking at.
  //
  // TWO axes, TWO distinct containers, and that is the point: the columns row
  // scrolls horizontally, the column body vertically. `scrollIntoView` would do
  // both by itself, but also several others, walking up ancestors where it must
  // not (see the note on the selection effect). So each gets its own `scrollBy`,
  // with the delta computed by `scrollDelta`.
  //
  // Horizontally the COLUMN is framed, not the card: columns are `snap-center`
  // and bringing only the card flush would leave the column cut in half.
  // Vertically the card, which is exactly what one wants to read.
  useEffect(() => {
    if (!scrollTarget) return;
    // The card enters the DOM only once the refetch replaced `tasks`: until then
    // this effect finds nothing and retries on the next round. If an active
    // filter keeps it out, no round comes: the deadline below makes sure no
    // target is left hanging.
    if (!tasks.some((t) => t.id === scrollTarget)) return;
    // TWO frames, not one. The effect runs in the same commit the card enters the
    // column, and rectangles must be read after layout, but the first frame is
    // not enough: the card exists and the column is still settling its height
    // (chips, previews, the rest of the card content taking place). Measured
    // there, the rectangle was ~55px higher than the truth, the scroll fell
    // short by as much and the card stopped behind the composer one time in two:
    // a flaky red that spoke about WHEN it was asked, not about the mechanism.
    // The second frame reads numbers that no longer move, and the smooth scroll
    // starts once from the right position.
    let secondFrame = 0;
    // Lives BEYOND this effect: the watch below goes on after
    // `setScrollTarget(null)` has cleaned the effect up, so its shutdown sits in
    // a ref and not in this run's cleanup.
    const frame = requestAnimationFrame(() => { secondFrame = requestAnimationFrame(() => {
      const row = columnsScrollRef.current;
      const card = row?.querySelector(`[data-task-card="${CSS.escape(scrollTarget)}"]`);
      setScrollTarget(null);
      if (!row || !card) return;
      const cardRect = card.getBoundingClientRect();
      const column = card.closest('[data-testid^="kanban-column-"]');
      if (column) {
        const rowRect = row.getBoundingClientRect();
        const colRect = column.getBoundingClientRect();
        const dx = scrollDelta({ start: rowRect.left, end: rowRect.right }, { start: colRect.left, end: colRect.right });
        if (dx !== 0) {
          // How far to scroll is not "the minimum to get back in": the row is a
          // `snap-x snap-mandatory` carousel, and its rest points are the
          // CENTRED columns. Asking for the minimum, the snap corrects on its own
          // towards the nearest point, which is the NEXT column, and the one just
          // framed goes out again, cut on the side it came from. So a position
          // the snap accepts is asked for directly: the column centred.
          // `scrollDelta` decides IF to move here, not by how much. A column
          // wider than the row (Review in a narrow pane) has no useful centre:
          // there the minimum applies, and the snap relaxes by itself because no
          // rest point would contain it.
          const centered = (colRect.left + colRect.right - rowRect.left - rowRect.right) / 2;
          row.scrollBy({ left: colRect.width >= rowRect.width ? dx : centered, behavior: 'smooth' });
        }
      }
      const body = card.closest('[data-testid^="kanban-column-body-"]');
      if (body) {
        const bodyRect = body.getBoundingClientRect();
        // The USEFUL bottom of the column is not its lower edge. The composer
        // ("Describe a task for the agent…") is an overlay anchored at the bottom
        // of the board area, and the band it covers is exactly where a new task
        // lands: it takes `kanban_order = max + 1`, so it goes to the bottom of
        // the column. Stopping at the edge puts the card just created BEHIND the
        // box you wrote it in: right rectangle, and you do not see it. For the
        // same reason the column body carries `pb-16`.
        //
        // The composer is MEASURED instead of copying its height into a constant:
        // it grows with the text, rises when focused, and disappears entirely in
        // some states (`hidden`, full-screen drawer below lg), so a fixed number
        // would be wrong in all three. Hidden it has an all-zero rect, the only
        // case to discard: `height > 0`.
        //
        // NO horizontal overlap test, however right it looks. This is a rAF that
        // fires when the card enters the DOM: the horizontal scroll was ASKED two
        // lines above, but it is smooth and has not happened yet, so the column
        // is still where it was, off screen, which is the whole reason we are
        // moving it. A `composerRect.left < bodyRect.right` read at that instant
        // compares the composer with a position about to stop existing and always
        // answers "they do not overlap": measured, the card went back to exactly
        // `edge - 8`, behind the composer. And the question is idle anyway,
        // because we are CENTRING the column, bringing it exactly where the
        // composer, centred too, sits.
        const usableBottom = () => {
          const composer = document.querySelector('[data-testid="board-task-composer"]');
          const composerRect = composer?.getBoundingClientRect();
          const covers = !!composerRect && composerRect.height > 0;
          return covers ? Math.min(body.getBoundingClientRect().bottom, composerRect.top) : body.getBoundingClientRect().bottom;
        };
        // A thread of margin: resting on the edge the card is technically in view
        // and looks cut.
        const dy = scrollDelta({ start: bodyRect.top + roomUnderBar(body), end: usableBottom() }, { start: cardRect.top, end: cardRect.bottom }, 8);
        if (dy !== 0) body.scrollBy({ top: dy, behavior: 'smooth' });
        // …and then we STAY available, because the composer just measured does not
        // have its final height yet. The gesture that creates the card is a send
        // FROM the composer: it empties, its textarea goes back to one line and
        // right after takes focus again and reopens (`min-h-[4.5rem]`, plus the
        // half step of `-translate-y-2`) with a 200ms transition. The two frames
        // of waiting above fall inside that transition, not after: measured, the
        // composer's top edge went from 625 to 578 (47px more of covered band),
        // and the card, correctly parked above the 625 of then, ended up behind
        // the box you had written it in. The scroll run had nothing to do with
        // it: `pb-36` still left 91px of unused scroll.
        //
        // So the position is not decided once: it is checked again on every size
        // change of composer and card, as long as the flash lasts. Only DOWNWARDS
        // (`d > 0`): scrolling back up would take back the scroll the viewer made
        // in the meantime.
        const ro = new ResizeObserver(() => {
          const c = card.getBoundingClientRect();
          const d = scrollDelta({ start: body.getBoundingClientRect().top + roomUnderBar(body), end: usableBottom() }, { start: c.top, end: c.bottom }, 8);
          if (d > 0) body.scrollBy({ top: d, behavior: 'smooth' });
        });
        const composerEl = document.querySelector('[data-testid="board-task-composer"]');
        if (composerEl) ro.observe(composerEl);
        ro.observe(card);
        keepClearRef.current?.();
        let stop = 0 as unknown as ReturnType<typeof setTimeout>;
        keepClearRef.current = () => { clearTimeout(stop); ro.disconnect(); keepClearRef.current = null; };
        stop = setTimeout(() => keepClearRef.current?.(), CREATED_FLASH_MS);
      }
    }); });
    return () => { cancelAnimationFrame(frame); cancelAnimationFrame(secondFrame); };
    // keepClearRef is a ref returned by useCreatedFlash — stable object, intentionally omitted.
    // setScrollTarget is the useState setter from useCreatedFlash — stable, intentionally omitted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollTarget, tasks]);
  // A target that never lands (active filter, creation on another board) does
  // not stay armed forever: scrolling half a minute later would be a yank that
  // answers nothing you are doing NOW.
  useEffect(() => {
    if (!scrollTarget) return;
    const t = setTimeout(() => setScrollTarget(null), CREATED_FLASH_MS);
    return () => clearTimeout(t);
    // setScrollTarget is the useState setter from useCreatedFlash — stable, intentionally omitted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollTarget]);

  return justMoved;
}
