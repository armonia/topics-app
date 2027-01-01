import { useLayoutEffect, useRef, useState } from 'react';
import type { WindowShare } from '../../lib/chatColumn';
import { joinColumn } from '../../lib/chatColumnLive';
import type { AreaRef, Rect } from './useAreaRect';

/**
 * Where the small window really goes, out of where it was left (`wanted`, in the area's coordinates; null while it is
 * docked, closed or out of sight): beside the text, over a question, or folded to the row of its pages (`chatColumn`).
 * Undefined for the frame that is never painted.
 */
export function useWindowShare(areaRef: AreaRef, topicId: string, wanted: Rect | null, bar: boolean): WindowShare | undefined {
  const [share, setShare] = useState<WindowShare>();
  const asked = useRef({ wanted, bar });
  const column = useRef<{ read: () => void; leave: () => void } | null>(null);
  const on = !!wanted;
  useLayoutEffect(() => {
    asked.current = { wanted, bar };
    column.current?.read();
  }, [wanted, bar]);
  useLayoutEffect(() => {
    const chat = areaRef.current;
    if (!chat || !on) return;
    const ask = () => {
      const { wanted: w, bar: isBar } = asked.current;
      return w && { box: { left: w.left, right: w.left + w.width, top: w.top, bottom: w.top + w.height }, bar: isBar };
    };
    const joined = joinColumn(chat, topicId, 'window', ask, setShare);
    column.current = joined;
    return () => { column.current = null; joined.leave(); };
  }, [areaRef, topicId, on]);
  return on ? share : undefined;
}
