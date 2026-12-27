/** What the chat's work row and its panel need: where they go, whether they are open, what is going. */
import { useEffect, useMemo, useState, type RefObject } from 'react';
import { workLayout } from '../../lib/chatWorkLayout';
import { useChatWaits } from '../../state/chatWaits';
import { useDismissedSubAgents } from '../../state/endedSubAgents';
import { useLiveWork, visibleRows } from '../../state/liveWork';
import type { Topic } from '../../types';

const OPEN_KEY = 'topics.chatWork.panel';

/** The panel comes back as it was left on this device; a sheet never opens by itself. */
function leftOpen(): boolean {
  try { return localStorage.getItem(OPEN_KEY) === 'open'; } catch { return false; }
}

export function useChatWork(topic: Pick<Topic, 'id' | 'sessionKey'>, pane: RefObject<HTMLElement | null>, taken: number) {
  const [size, setSize] = useState({ width: 0, measure: Number.NaN });
  useEffect(() => {
    const el = pane.current;
    if (!el) return;
    const read = () => {
      const measure = Number.parseFloat(getComputedStyle(el).getPropertyValue('--chat-measure') || '820');
      setSize((was) => (was.width === el.clientWidth && Object.is(was.measure, measure) ? was : { width: el.clientWidth, measure }));
    };
    read();
    const seen = new ResizeObserver(read);
    seen.observe(el);
    return () => seen.disconnect();
  }, [pane]);
  const [panel, setPanel] = useState(leftOpen);
  const [sheet, setSheet] = useState(false);
  const layout = useMemo(() => workLayout(size.width - taken, size.measure, panel), [size, taken, panel]);
  const wide = layout.mode === 'panel';
  const setOpen = (open: boolean) => {
    if (!wide) { setSheet(open); return; }
    setPanel(open);
    try { localStorage.setItem(OPEN_KEY, open ? 'open' : 'closed'); } catch { /* the panel still opens */ }
  };
  const rows = visibleRows(useLiveWork(topic.id), useDismissedSubAgents());
  const agents = rows.filter((r) => r.kind === 'agent' && r.state !== 'ended').length;
  const atWork = rows.filter((r) => r.kind === 'agent' && r.state === 'working').length;
  const waits = useChatWaits(topic.id, topic.sessionKey);
  return { layout, open: wide ? panel : sheet, setOpen, agents, atWork, waits };
}
