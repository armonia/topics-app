/**
 * THE LIVE TURN'S BUBBLE ONLY GROWS (CHAT-SCROLL-02).
 *
 * While a turn runs, what is above its status row grows and shrinks once per
 * command: a body opens by itself and closes when the command is over, three
 * rows fold into one group, a group opens on the running call and closes
 * between two. Each shrink pulled the status row, and with a reader at the
 * bottom the whole transcript, back down: 1673 px of it over thirty commands
 * (27/12). Here the bubble keeps the tallest height it has reached, so a
 * command that ends leaves its room to the next one and nothing moves.
 *
 * The end of the turn does not take it away. The room stands between the
 * answer and its status row, so without it one of the two has to move under the
 * reader (`chat-turn-end-still`: 28-90 px after three commands). As the commands
 * of a turn watched live stay spread out (`turnFold.ts`), its room stays while it
 * is the last answer, and goes with the next message, when the view moves anyway:
 * the transcript then turns what is left into room below the last row
 * (`useSteadyTail`). It goes sooner when nobody sees it go: below the view of a
 * reader who scrolled up, or in a hidden window. It also goes when the column
 * changes width, and when a person clicks inside the bubble: a fold closed by hand gives its
 * height back, as everywhere else in the transcript.
 */
import { useCallback, useContext, useLayoutEffect, useRef, type RefCallback } from 'react';
import { MOTION } from '../../lib/motion';
import { TranscriptDisclosureContext, type LiveFloor } from './transcriptDisclosure';

/** After a click the bubble follows its content for the fold's animation, then holds again. */
const HANDS_ON_MS = MOTION.base + 160;

export interface Floor { height: number; width: number }

/** The floor after a measure of the content. Whole pixels: a fraction would make the pinned view tremble by it. */
export function floorAfter(floor: Floor, content: Floor, handsOn: boolean): Floor {
  if (handsOn) return { height: 0, width: content.width };
  const sameColumn = Math.abs(floor.width - content.width) < 1;
  return { height: Math.max(sameColumn ? floor.height : 0, Math.ceil(content.height)), width: content.width };
}

/**
 * Is the room below the content out of sight? Below the view it is taken away
 * without a pixel moving, and a window nobody looks at shows nothing at all.
 */
export function roomUnseen(contentBottom: number, viewBottom: number, windowHidden: boolean): boolean {
  return windowHidden || contentBottom >= viewBottom;
}

/**
 * The ref of the natural content; its parent is the box that keeps the height.
 * A ref and not an effect: a live bubble is born without content (the loader
 * alone), and an effect keyed on `live` found nothing there and never ran again.
 *
 * `keep` outlives `live`: the turn is over and this is still the last answer.
 */
export function useLiveFloor(live: boolean, keep: boolean): RefCallback<HTMLElement> {
  const transcript = useContext(TranscriptDisclosureContext);
  const holds = live || keep;
  const liveRef = useRef(live);
  const ownRef = useRef<LiveFloor | null>(null);
  useLayoutEffect(() => {
    liveRef.current = live;
    // A turn that ends in a hidden window: no event will say so later.
    if (!live && keep) ownRef.current?.letGoUnseen(Infinity);
  }, [live, keep]);
  return useCallback((content) => {
    const box = content?.parentElement;
    if (!holds || !content || !box) return;
    let floor: Floor = { height: 0, width: 0 };
    let handsOnUntil = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The column's width, not the content's: the bubble is as wide as what it holds, and that changes with every row.
    const column = content.closest('[data-row-body]') ?? box;
    const measure = () => {
      const { height } = content.getBoundingClientRect();
      const { width } = column.getBoundingClientRect();
      // A hidden pane measures zero: that is not a column that got narrower.
      if (width === 0) return;
      const next = floorAfter(floor, { height, width }, Date.now() < handsOnUntil);
      if (next.height !== floor.height) box.style.minHeight = next.height ? `${next.height}px` : '';
      floor = next;
    };
    /** The turn is over and its room is out of sight: it goes now, instead of with the next message. */
    const letGoUnseen = (viewBottom: number) => {
      if (liveRef.current || floor.height === 0) return;
      const { bottom, height } = content.getBoundingClientRect();
      if (height === 0 || !roomUnseen(bottom, viewBottom, document.hidden)) return;
      floor = { ...floor, height: Math.ceil(height) };
      box.style.minHeight = '';
    };
    const onVisibility = () => letGoUnseen(Infinity);
    const onClick = () => {
      handsOnUntil = Date.now() + HANDS_ON_MS;
      clearTimeout(timer);
      timer = setTimeout(measure, HANDS_ON_MS + 1);
      measure();
    };
    const handle: LiveFloor = { measure, letGoUnseen };
    ownRef.current = handle;
    const leave = transcript?.keepsHeight?.(handle);
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    measure();
    content.addEventListener('click', onClick, true);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      observer.disconnect();
      leave?.();
      if (ownRef.current === handle) ownRef.current = null;
      clearTimeout(timer);
      content.removeEventListener('click', onClick, true);
      document.removeEventListener('visibilitychange', onVisibility);
      transcript?.turnSettling?.();
      box.style.minHeight = '';
    };
  }, [holds, transcript]);
}
