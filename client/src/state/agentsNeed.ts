/**
 * THE ONE NUMBER OF AGENTS: what waits for the person or is broken, never what
 * works. The tile in the column and «Now» in the page both read it here. With
 * the page open it is the page's own rows, so it is the sum of its two boxes;
 * closed, the same rows from what the bell and `agentsBeside` already hold.
 * Only the channels, whose state comes in half a megabyte, are as the page last
 * read them.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { useTabNotifications } from '../hooks/useTabNotifications';
import { asksOf, jobsOnBell } from '../lib/agentsNeed';
import { closedAutomationRows, setupFaults } from '../lib/automationFaults';
import { toFixCount } from '../lib/automations';
import { refreshAgentsBeside, useAgentsBeside } from './agentsBeside';
import { useBellHubPart } from './bellHubPart';
import { useHubEverRead, useHubLive } from './hubLive';
import { useSystemHealth } from './systemHealth';
import { useSharedNow } from './useSharedNow';

interface PageNeed {
  /** The rows of «Needs you» that are not questions, and all of «Broken». */
  rows: number;
  channelsDown: boolean;
}

let page: PageNeed | null = null;
let channelsDown = false;
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** The page's rows while «Now» is on screen and read; null when it goes. */
export function publishAgentsNeed(next: PageNeed | null): void {
  if (next?.rows === page?.rows && next?.channelsDown === page?.channelsDown) return;
  page = next;
  if (next) channelsDown = next.channelsDown;
  else refreshAgentsBeside();
  for (const l of listeners) l();
}

export function useAgentsNeed(): { asks: number; toFix: number; total: number } {
  const { bell } = useTabNotifications();
  const hub = useBellHubPart();
  const summary = useHubLive().automations;
  const present = useHubEverRead();
  const { problems } = useSystemHealth();
  const { jobs, checkRed } = useAgentsBeside();
  const now = useSharedNow();
  const seen = useSyncExternalStore(subscribe, () => page);
  const mute = useSyncExternalStore(subscribe, () => channelsDown);
  const asks = asksOf(bell.layout).length;
  const counted = present && summary?.data !== undefined ? toFixCount(summary.data) ?? 0 : 0;
  const onBell = jobsOnBell(bell.layout).sort().join();
  useEffect(() => { refreshAgentsBeside(); }, [onBell]);
  const closed = () => {
    const look = present ? hub?.look ?? null : null;
    // Before the hub's list is read, its own count stands.
    return closedAutomationRows(look?.rows ?? [], jobs ?? [], now) + (look?.silent ?? counted)
      + setupFaults(problems ?? []).broken.length + Number(checkRed) + Number(mute) + Number(present && hub?.downSince != null);
  };
  const toFix = seen ? seen.rows : closed();
  return { asks, toFix, total: asks + toFix };
}
