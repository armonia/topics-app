/**
 * THE ONE NUMBER OF AGENTS: what waits for the person or is broken, never what
 * works. The tile in the column and «Now» in the page both read it here. With
 * the page open it is the page's own rows, so it is the sum of its two boxes;
 * closed, the same rows from what the bell and `agentsBeside` already hold.
 * Only the channels, whose state comes in half a megabyte, are as the page last
 * read them.
 */
import { useSyncExternalStore } from 'react';
import { useTabNotifications } from '../hooks/useTabNotifications';
import { asksOf, automationsNeed, jobsOnBell } from '../lib/agentsNeed';
import { setupFaults } from '../lib/automationFaults';
import { toFixCount } from '../lib/automations';
import { rereadAgentsBeside, useAgentsBeside } from './agentsBeside';
import { useBellHubPart } from './bellHubPart';
import { useHubEverRead, useHubLive } from './hubLive';
import { useSystemHealth } from './systemHealth';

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
  else void rereadAgentsBeside();
  for (const l of listeners) l();
}

export function useAgentsNeed(): { asks: number; toFix: number; total: number } {
  const { bell } = useTabNotifications();
  const hub = useBellHubPart();
  const summary = useHubLive().automations;
  const present = useHubEverRead();
  const { problems } = useSystemHealth();
  const { toSwitchOn, checkRed } = useAgentsBeside();
  const seen = useSyncExternalStore(subscribe, () => page);
  const mute = useSyncExternalStore(subscribe, () => channelsDown);
  const asks = asksOf(bell.layout).length;
  const counted = present && summary?.data !== undefined ? toFixCount(summary.data) ?? 0 : 0;
  const closed = () => automationsNeed([...new Set([...toSwitchOn, ...jobsOnBell(bell.layout)])], present ? hub?.look ?? null : null, counted)
    + setupFaults(problems ?? []).broken.length + Number(checkRed) + Number(mute) + Number(present && hub?.downSince != null);
  const toFix = seen ? seen.rows : closed();
  return { asks, toFix, total: asks + toFix };
}
