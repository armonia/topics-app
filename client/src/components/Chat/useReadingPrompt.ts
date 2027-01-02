import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { isJumpSettling, rowBody } from './placeRowAt';

/** Below this height the line would eat the little there is to read (a phone with the keyboard up). */
const MIN_READING_PX = 480;
/** A jump begins within this time of its row being loaded; once it has settled a move of the row is the reader's. */
const CURSOR_SETTLE_MS = 400;
const CURSOR_MOVED_PX = 8;

export interface Reading {
  /** Number of the prompt whose answer is under the edge; 0 = none. */
  n: number;
  /** What is under the edge is the answer to it, not the prompt itself. */
  out: boolean;
  /** Nothing of that prompt is left to read: past the foot of the bar, whose ground is full (CHROME-UNDER-02). */
  gone: boolean;
}

const NOTHING: Reading = { n: 0, out: false, gone: false };

/** The first row whose bottom is under `edge` (rows are in order, so a binary search); -1 when all are above. */
export function firstRowBelow(rows: ArrayLike<{ getBoundingClientRect(): { bottom: number } }>, edge: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.getBoundingClientRect().bottom > edge) hi = mid;
    else lo = mid + 1;
  }
  return lo < rows.length ? lo : -1;
}

/**
 * Which of their messages the reader is under, read once per frame after a
 * scroll: a few boxes of the rows drawn and a lookup, whatever the length of
 * the chat. React hears about it only when the answer changes.
 *
 * `cursorRow` is where the last jump went; `onCursorLost` says the reader has
 * moved away from it.
 */
export function useReadingPrompt({ scrollerEl, lineRef, edgePx, numberAt, lastNumber, isPromptRow, cursorKey, cursorRow, onCursorLost }: {
  scrollerEl: HTMLElement | null;
  /** An element whose top is the free top of the transcript. */
  lineRef: RefObject<HTMLElement | null>;
  edgePx: number;
  numberAt: Int32Array;
  lastNumber: number;
  isPromptRow: (row: number) => boolean;
  /** Which jump the cursor belongs to: another one starts over. */
  cursorKey: number;
  /** Row of the last jump: -1 while it is not loaded yet, null without one. */
  cursorRow: number | null;
  onCursorLost: () => void;
}): Reading {
  const [reading, setReading] = useState<Reading>(NOTHING);
  const now = { edgePx, numberAt, lastNumber, isPromptRow, cursorKey, cursorRow, onCursorLost };
  const latest = useRef(now);
  const cursorAt = useRef<{ key: number; y: number; settled: number } | null>(null);
  const scheduleRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    latest.current = now;
    scheduleRef.current?.();
  });

  useEffect(() => {
    const el = scrollerEl;
    if (!el) return;
    let frameRequest = 0;
    let watched: Element | null = null;
    const schedule = () => { frameRequest ||= requestAnimationFrame(read); };
    const ro = new ResizeObserver(schedule);
    function read() {
      frameRequest = 0;
      const line = lineRef.current;
      const list = el!.querySelector('[data-testid="virtuoso-item-list"]');
      if (!line || !list || el!.clientHeight === 0) return;
      if (list !== watched) {
        if (watched) ro.unobserve(watched);
        ro.observe(list);
        watched = list;
      }
      const s = latest.current;
      let next = NOTHING;
      if (el!.clientHeight >= MIN_READING_PX && s.lastNumber > 0 && list.children.length > 0) {
        const at = firstRowBelow(list.children, line.getBoundingClientRect().top + s.edgePx);
        const row = at < 0 ? s.numberAt.length : Number((list.children[at] as HTMLElement).dataset.index);
        const out = !s.isPromptRow(row);
        // The rows drawn above the edge, up to the prompt: past the first one that ends over the foot of the bar there is no more to see.
        const top = line.getBoundingClientRect().top;
        let i = at < 0 ? list.children.length - 1 : at - 1;
        let gone = out;
        for (; gone && i >= 0 && list.children[i]!.getBoundingClientRect().bottom > top + 0.5; i--) {
          if (s.isPromptRow(Number((list.children[i] as HTMLElement).dataset.index))) gone = false;
        }
        next = { n: row < s.numberAt.length ? s.numberAt[row]! : s.lastNumber, out, gone };
      }
      setReading((prev) => (prev.n === next.n && prev.out === next.out && prev.gone === next.gone ? prev : next));

      if (s.cursorRow === null || s.cursorRow < 0) return;
      const target = list.querySelector(`:scope > [data-index="${s.cursorRow}"]`);
      const y = target ? rowBody(target).getBoundingClientRect().top : Infinity;
      const t = performance.now();
      if (cursorAt.current?.key !== s.cursorKey) cursorAt.current = { key: s.cursorKey, y, settled: t + CURSOR_SETTLE_MS };
      if (t < cursorAt.current.settled || isJumpSettling(el!)) { cursorAt.current.y = y; schedule(); }
      else if (!(Math.abs(y - cursorAt.current.y) <= CURSOR_MOVED_PX)) s.onCursorLost();
    }
    scheduleRef.current = schedule;
    el.addEventListener('scroll', schedule, { passive: true });
    ro.observe(el);
    schedule();
    return () => {
      scheduleRef.current = null;
      cancelAnimationFrame(frameRequest);
      el.removeEventListener('scroll', schedule);
      ro.disconnect();
    };
  }, [scrollerEl, lineRef]);

  return reading;
}
