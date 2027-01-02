/**
 * WHAT SHRINKS UNDER A RUNNING TURN DOES NOT PULL THE TRANSCRIPT DOWN (CHAT-SCROLL-02).
 *
 * At the bottom of a chat the last row stands on whatever is below it: the
 * strips, the background work line, the composer's own height. When one of
 * those goes away while the turn runs, the list gets shorter than the view and
 * the browser clamps it, so every row comes down by that height, to go back up
 * with the next thing that appears.
 *
 * `settle` runs in the list's ResizeObserver, between layout and paint: if the
 * last row the view was resting on came down, it is put back where it was
 * painted, and the missing height becomes the room below the last row that a
 * fold closed near the end already leaves (`--chat-anchor-slack`). New output
 * fills that room before the view moves again.
 *
 * Only for a reader at the bottom, only while a turn runs or has just ended:
 * anywhere else a list that gets shorter is the reader's own doing.
 */
import { useCallback, useMemo, useRef, type RefObject } from 'react';
import { animateEl, EASE, MOTION } from '../../lib/motion';
import { BOTTOM_RELEASE_PX } from './scrollAuthority';
import type { LiveFloor } from './transcriptDisclosure';
import { ANCHOR_SLACK_PROPERTY, type useDisclosureAnchor } from './useDisclosureAnchor';

/** The end of a turn is still the turn: the live bubble lets go of its floor there. */
const TURN_END_GRACE_MS = 1_000;

/** How many rows are remembered: the window that sent the message reads the history again at the end of the turn, and its last rows are drawn anew. */
const REMEMBERED_ROWS = 6;

interface Rest { rows: Array<{ row: Element; top: number; key: string | null }>; viewHeight: number; width: number }

/** The message a row draws. A virtual row's element shows another one once a row above it leaves the list. */
const keyOf = (row: Element) => row.querySelector('[data-row-key]')?.getAttribute('data-row-key') ?? null;

/** The element that now draws what `rest` drew, or null when it is not on screen any more. */
export function sameRow(rest: { row: Element; key: string | null }, rows: ArrayLike<Element>, key: (row: Element) => string | null): Element | null {
  const { row } = rest;
  if (row.isConnected && key(row) === rest.key) return row;
  return rest.key === null ? null : Array.from(rows).find((r) => key(r) === rest.key) ?? null;
}

/** How far the view must go to put a row back where it was painted; a row that went up is output, not a loss. */
export function dropOf(before: number, now: number): number {
  const drop = now - before;
  return drop >= 0.5 ? drop : 0;
}

/**
 * Whether putting the rows back up by `drop` still leaves the reader something to read: the last row must end in the
 * lower half of the view. A strip or a command that goes is a few rows; the room a whole turn leaves when the next
 * message arrives is as tall as its open commands were. Held as empty room it took 58% of a 760 px view after an
 * answer to a question (28/12), with the answer pushed up. Then the end comes down, as in any list.
 */
export function staysInSight(lastRowBottom: number, drop: number, viewHeight: number): boolean {
  return lastRowBottom - drop >= viewHeight / 2;
}

/** One empty line under the answer is allowed; more is closed at the end of the turn. */
const EMPTY_LINE_PX = 24;

/** A turn that left no room of its own, over at most a line of older room: closing that line would move the answer for nothing. */
export function staysAsItIs(room: number, older: number): boolean {
  return room < 1 && older <= EMPTY_LINE_PX;
}

export interface SteadyTail {
  /** Remembers where the last rows rest. After every pin too: a growth is seen before its pin, with the view still short of the bottom. */
  record(el: HTMLElement): void;
  /** Between layout and paint; `held` = the view follows the bottom and nobody else is moving it. */
  settle(el: HTMLElement, held: boolean, moveTo: (el: HTMLElement, target: number) => void): void;
}

export function useSteadyTail(): SteadyTail {
  const restRef = useRef<Rest | null>(null);
  return useMemo(() => {
    // Where the rows are laid out, not where the closing of a turn's room is drawing them (`roomLeft`): that slide,
    // read as rows coming down, was put back as room below, and the answer went down and up again.
    const topIn = (el: HTMLElement) => {
      const list = el.querySelector('[data-testid="virtuoso-item-list"]');
      const slide = list?.getAnimations().length ? new DOMMatrixReadOnly(getComputedStyle(list).transform).m42 : 0;
      const box = el.getBoundingClientRect().top + slide;
      return (row: Element) => row.getBoundingClientRect().top - box;
    };
    const record = (el: HTMLElement) => {
      const topOf = topIn(el);
      const rows: Rest['rows'] = [];
      if (el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_RELEASE_PX) {
        let row = el.querySelector('[data-testid="virtuoso-item-list"]')?.lastElementChild;
        for (; row && rows.length < REMEMBERED_ROWS; row = row.previousElementSibling) rows.push({ row, top: topOf(row), key: keyOf(row) });
      }
      restRef.current = rows.length ? { rows, viewHeight: el.clientHeight, width: el.clientWidth } : null;
    };
    return {
    record,
    settle(el, held, moveTo) {
      const rest = restRef.current;
      const topOf = topIn(el);
      if (held && rest && rest.viewHeight === el.clientHeight && rest.width === el.clientWidth) {
        const list = el.querySelector('[data-testid="virtuoso-item-list"]');
        // The lowest row still there: every row above the loss came down by the same amount.
        let drop = 0;
        for (const was of rest.rows) {
          const now = sameRow(was, list?.children ?? [], keyOf);
          if (now) { drop = dropOf(was.top, topOf(now)); break; }
        }
        const last = list?.lastElementChild;
        if (drop > 0 && last && staysInSight(last.getBoundingClientRect().bottom - el.getBoundingClientRect().top, drop, el.clientHeight)) moveTo(el, el.scrollTop + drop);
      }
      record(el);
    },
  };
  }, []);
}

/** What the transcript does with it: when the tail is held, and what the rows hear of it (`TranscriptDisclosureContext`). */
export function useTurnTail({ steadyTail, disclosure, scrollerElRef, liveFloorRef, followsTurn }: {
  steadyTail: SteadyTail;
  disclosure: ReturnType<typeof useDisclosureAnchor>;
  scrollerElRef: RefObject<HTMLElement | null>;
  liveFloorRef: RefObject<LiveFloor | null>;
  followsTurn: (settling: boolean) => boolean;
}) {
  /** Until when a turn that ended still counts as running. */
  const graceUntilRef = useRef(0);
  const turnEnded = useCallback(() => { graceUntilRef.current = Date.now() + TURN_END_GRACE_MS; }, []);
  /** Puts back what came down while a turn runs, or has just ended. */
  const settleTail = useCallback((el: HTMLElement) => {
    steadyTail.settle(el, followsTurn(Date.now() < graceUntilRef.current) && !disclosure.holding(), disclosure.moveTo);
  }, [steadyTail, disclosure, followsTurn]);
  const transcript = useMemo(() => ({
    ...disclosure,
    keepsHeight: (floor: LiveFloor) => {
      liveFloorRef.current = floor;
      return () => { if (liveFloorRef.current === floor) liveFloorRef.current = null; };
    },
    /**
     * THE ROOM OF A FINISHED TURN CLOSES ONCE, under the message's own row. A reader at the end sees the answer come
     * down to its place in one short movement (at once with reduced motion or in a hidden window); a reader further up
     * sees nothing move: what the view would lack is kept below and goes as they scroll.
     */
    roomLeft: (giveBack: () => void) => {
      turnEnded();
      // After the commit that ended the turn, before its paint: inside it the rows are half changed.
      queueMicrotask(() => {
        const el = scrollerElRef.current;
        const list = el?.querySelector('[data-testid="virtuoso-item-list"]');
        const last = list?.lastElementChild;
        if (!el || !list || !last || el.clientHeight === 0) { giveBack(); return; }
        settleTail(el);
        const from = el.scrollTop;
        const atEnd = followsTurn(true) && el.scrollHeight - from - el.clientHeight <= BOTTOM_RELEASE_PX;
        const top = last.getBoundingClientRect().top;
        const tall = el.scrollHeight;
        giveBack();
        if (!atEnd) { if (el.scrollTop < from) disclosure.moveTo(el, from); return; }
        if (staysAsItIs(tall - el.scrollHeight, parseFloat(getComputedStyle(el).getPropertyValue(ANCHOR_SLACK_PROPERTY)) || 0)) return;
        disclosure.clearSlack(el);
        el.scrollTop = el.scrollHeight;
        const drop = last.getBoundingClientRect().top - top;
        steadyTail.record(el);
        // `backwards`: WebKit may paint a frame before the slide begins, and the answer showed there at its end already.
        if (drop >= 1) animateEl(list, [{ transform: `translateY(${-drop}px)` }, { transform: 'none' }], { duration: MOTION.base, easing: EASE.standard, fill: 'backwards' });
      });
    },
  }), [disclosure, followsTurn, liveFloorRef, scrollerElRef, settleTail, steadyTail, turnEnded]);
  return { settleTail, turnEnded, transcript };
}
