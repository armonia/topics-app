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
 * The end of the turn gives it back: the finished message's row stands right under
 * the answer, and the room that was left closes once under it, moved by the
 * transcript that knows where the reader is (`roomLeft`). It also goes when the
 * column changes width, and when a person clicks inside the bubble: a fold closed
 * by hand gives its height back, as everywhere else in the transcript.
 */
import { useCallback, useContext, type RefCallback } from 'react';
import { MOTION } from '../../lib/motion';
import { TranscriptDisclosureContext } from './transcriptDisclosure';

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
 * The ref of the natural content; its parent is the box that keeps the height.
 * A ref and not an effect: a live bubble is born without content (the loader
 * alone), and an effect keyed on `live` found nothing there and never ran again.
 */
export function useLiveFloor(live: boolean): RefCallback<HTMLElement> {
  const transcript = useContext(TranscriptDisclosureContext);
  return useCallback((content) => {
    const box = content?.parentElement;
    if (!live || !content || !box) return;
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
    const onClick = () => {
      handsOnUntil = Date.now() + HANDS_ON_MS;
      clearTimeout(timer);
      timer = setTimeout(measure, HANDS_ON_MS + 1);
      measure();
    };
    const leave = transcript?.keepsHeight?.({ measure });
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    measure();
    content.addEventListener('click', onClick, true);
    return () => {
      observer.disconnect();
      leave?.();
      clearTimeout(timer);
      content.removeEventListener('click', onClick, true);
      const giveBack = () => { box.style.minHeight = ''; };
      if (transcript?.roomLeft && box.isConnected) transcript.roomLeft(giveBack);
      else giveBack();
    };
  }, [live, transcript]);
}
