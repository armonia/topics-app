/** What the chat's work row and its panel need: where they go, whether they are open, what is going. */
import { useEffect, useMemo, useState, type RefObject } from 'react';
import { useLayoutMobile } from '../../hooks/useMobile';
import { useCheckpoints } from '../../hooks/useCheckpoints';
import { useLocale, useT } from '../../hooks/useT';
import { workLayout } from '../../lib/chatWorkLayout';
import { ownWaits } from '../../state/chatOwnWaits';
import { useChatWaits, useWorkPulse } from '../../state/chatWaits';
import { useDismissedSubAgents } from '../../state/endedSubAgents';
import { useLiveWork, visibleRows } from '../../state/liveWork';
import { useLocalWaits } from '../../state/localWaits';
import { useMailWaits } from '../../state/mailWaits';
import { usePagesInUse } from '../../state/unattendedPages';
import { composerStopsTasks } from '../../state/backgroundWork';
import { useTopicBackgroundTasks } from '../../state/signals';
import type { Topic } from '../../types';

const openKey = (topicId: string) => `topics.chatWork.${topicId}`;

/** The panel comes back as it was left in THIS chat on this device: open in another one, it would open here by itself. */
function leftOpen(topicId: string): boolean {
  try { return localStorage.getItem(openKey(topicId)) === 'open'; } catch { return false; }
}

/** `saves`: this chat keeps checkpoints (the coordinator's does not, and its routes refuse to say). */
export function useChatWork(topic: Pick<Topic, 'id' | 'sessionKey'>, pane: RefObject<HTMLElement | null>, taken: number, saves: boolean) {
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
  const [picked, setPicked] = useState<{ id: string; panel?: boolean; sheet?: boolean; hand?: number }>({ id: topic.id });
  const remembered = useMemo(() => leftOpen(topic.id), [topic.id]);
  const phone = useLayoutMobile();
  const mine = picked.id === topic.id ? picked : undefined;
  const panel = mine?.panel ?? remembered;
  const sheet = mine?.sheet ?? false;
  const layout = useMemo(() => workLayout(size.width - taken, size.measure, panel, phone), [size, taken, panel, phone]);
  const wide = layout.mode === 'panel';
  const hand = (mine?.hand ?? 0) + 1;
  const setOpen = (open: boolean) => {
    // Over a narrow chat it is the same panel: a chat that widens keeps what was opened, or shut, by hand.
    if (!wide) { setPicked({ id: topic.id, panel: phone ? panel : open, sheet: open, hand }); return; }
    setPicked({ id: topic.id, panel: open, sheet: open && sheet, hand });
    try { localStorage.setItem(openKey(topic.id), open ? 'open' : 'closed'); } catch { /* the panel still opens */ }
  };
  const rows = visibleRows(useLiveWork(topic.id), useDismissedSubAgents());
  const agentRows = rows.filter((r) => r.kind === 'agent' && r.state !== 'ended');
  const agents = agentRows.length;
  const working = agentRows.filter((r) => r.kind === 'agent' && r.state === 'working');
  const atWork = working.length;
  // Those at work first: the line that names them is cut at its end.
  const agentNames = [...working, ...agentRows.filter((r) => !working.includes(r))].map((r) => r.name);
  const starts = working.map((r) => Date.parse(r.startedAt)).filter(Number.isFinite);
  const agentsSince = starts.length ? Math.min(...starts) : undefined;
  // A command that runs is work of the chat (BGVIS-07); a server it started is not, unless its end wakes the chat (BGVIS-08).
  const isServer = (r: (typeof rows)[number]) => r.kind === 'command' && r.listen.length > 0 && !r.wakes;
  const servers = rows.filter(isServer).length;
  const commandNames = rows.filter((r) => r.kind === 'command' && !isServer(r)).map((r) => r.name);
  const commands = commandNames.length;
  const stops = composerStopsTasks(useTopicBackgroundTasks(topic.id));
  const waits = useChatWaits(topic.id, topic.sessionKey);
  const pages = usePagesInUse({ topicId: topic.id });
  const pulse = useWorkPulse(topic.id);
  // Read here, shut panel or not: the row tells them, the door counts them, the panel draws them.
  const mail = useMailWaits({ kind: 'chat', id: topic.sessionKey });
  const local = useLocalWaits(topic.sessionKey);
  const tr = useT();
  const locale = useLocale();
  const own = useMemo(() => ownWaits(mail.waits, local.waits, tr, locale), [mail.waits, local.waits, tr, locale]);
  const checkpoints = useCheckpoints(topic.id);
  const loadCheckpoints = checkpoints.load;
  useEffect(() => { if (saves) void loadCheckpoints(); }, [saves, loadCheckpoints]);
  const open = wide ? panel : sheet;
  // Folded to its head (`chatColumn`) it is not what the click asks for: it comes back whole.
  const toggle = () => setOpen(!open || !!pane.current?.querySelector('aside[data-folded]'));
  // `taken` is the docked window's: the panel stands at the edge of the chat, not of the pane that holds both.
  return { layout: { ...layout, right: layout.right + taken, hand: mine?.hand }, open, setOpen, toggle, rows: rows.length, agents, atWork, commands, servers, agentNames, commandNames, agentsSince, pages, stops, waits, own, mail, local, checkpoints, ...pulse };
}
