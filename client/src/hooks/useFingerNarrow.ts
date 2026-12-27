import { useLayoutEffect, useState } from 'react';
import { LAYOUT_MOBILE_WIDTH, TOUCH_NARROW_WIDTH } from './useMobile';
import { useMediaQuery } from './useMediaQuery';

/**
 * Is this box too narrow for two columns, under a finger?
 *
 * The threshold is the shell's own (`LAYOUT_MOBILE_WIDTH`), asked of the BOX
 * and not of the window: a project beside the column of an upright tablet has
 * 578px in a window of 834, and its file panel left the chat 354 of them. The
 * window with a mouse keeps its columns as they are: there one drags them.
 * A window up to `TOUCH_NARROW_WIDTH` (an upright tablet, a small one lying
 * down) is narrow with its column closed too: closing one column to read
 * better must not bring out another.
 *
 * Give it the box as state (a callback ref): a project draws its window only
 * once its layout has been read, after the first effects have run.
 */
export function useFingerNarrow(box: HTMLElement | null): boolean {
  const finger = useMediaQuery('(pointer: coarse)');
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    if (!box || !finger) return;
    // A pane kept alive out of sight measures 0, which says nothing about its width.
    const read = () => { if (box.clientWidth > 0) setNarrow(box.clientWidth < LAYOUT_MOBILE_WIDTH || window.innerWidth <= TOUCH_NARROW_WIDTH); };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(box);
    return () => observer.disconnect();
  }, [box, finger]);
  return finger && narrow;
}
