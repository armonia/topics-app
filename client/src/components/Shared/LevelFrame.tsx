/**
 * THE INSIDE OF A PANEL WHOSE ROWS OPEN LEVELS.
 *
 * A level opens beside its row where there is room, and that needs nothing from
 * the host. Where there is none (a narrow window, the phone) it takes the
 * host's place instead: same panel, same width, and «‹ Title» on top. The rows
 * it replaces stay MOUNTED under it: the level is a React child of its row, and
 * on the way back the list must be as it was, scroll included.
 *
 * `display: contents` while uncovered, so a host that lays its children out
 * itself (a flex column) does not notice the frame.
 */
import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MenuWidth } from '../../lib/popoverStyles';
import { LEVEL_COVERED_ATTR, LevelFrameContext } from './levelFrameContext';

export function LevelFrame({ width, onCovered, children }: {
  width: MenuWidth;
  /** Told when a level takes the rows' place and when it gives it back: a host that fixed its height for the rows frees it. */
  onCovered?: (covered: boolean) => void;
  children: React.ReactNode;
}) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [inside, setInside] = useState<object | null>(null);
  const scrolled = useRef<Array<[Element, number]>>([]);

  const enter = useCallback((token: object) => {
    // The level starts from its top; the rows get their scroll back on return.
    scrolled.current = [];
    for (let el = slot?.parentElement; el; el = el.parentElement) {
      if (el.scrollTop > 0) scrolled.current.push([el, el.scrollTop]);
    }
    setInside(token);
  }, [slot]);
  const leave = useCallback((token: object) => setInside((now) => (now === token ? null : now)), []);
  const covered = inside !== null;
  useLayoutEffect(() => {
    for (const [el, top] of scrolled.current) el.scrollTo({ top: covered ? 0 : top, behavior: 'instant' });
  }, [covered]);

  useLayoutEffect(() => { onCovered?.(covered); }, [covered, onCovered]);

  const { hosts: above } = useContext(LevelFrameContext);
  const hosts = useMemo(() => [{ current: slot?.parentElement ?? null }, ...above], [slot, above]);
  const frame = useMemo(() => ({ width, slot, hosts, enter, leave }), [width, slot, hosts, enter, leave]);
  return (
    <LevelFrameContext.Provider value={frame}>
      <div {...{ [LEVEL_COVERED_ATTR]: covered ? '' : undefined }} style={{ display: covered ? 'none' : 'contents' }}>
        {children}
      </div>
      <div ref={setSlot} style={{ display: covered ? 'contents' : 'none' }} />
    </LevelFrameContext.Provider>
  );
}
