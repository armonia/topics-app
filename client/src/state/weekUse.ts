/**
 * The week's quota for the user menu, kept in memory so the menu opens with its
 * figure. The reads are the Usage page's own, and at most one round every
 * `KEEP_MS`: opening the menu again asks for nothing.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { readProxyAccounts } from '../lib/accountQuotas';
import { readQuotaReadings } from '../lib/hubUsage';
import { readQuotaUse, withWeek } from '../lib/quotaUse';
import { apiFetch } from '../lib/shell/net';
import { accountsWeekUse, planWeekUse, type WeekUse } from '../lib/weekUse';
import { hubEverRead, useHubEverRead } from './hubLive';
import { usePlanUsage } from './planUsage';
import { useSharedNow } from './useSharedNow';

const KEEP_MS = 5 * 60_000;

interface Raw { profiles: unknown; readings: unknown; use: unknown }
let raw: Raw | null = null;
let askedAt = -Infinity;
const listeners = new Set<() => void>();

const read = async (path: string): Promise<unknown> => {
  try {
    const answer = await apiFetch(path);
    return answer.ok ? await answer.json() : null;
  } catch { return null; }
};

/** Without the hub there are no accounts to read: the plan's window answers instead. */
export async function refreshWeekUse(): Promise<void> {
  if (!hubEverRead() || Date.now() - askedAt < KEEP_MS) return;
  askedAt = Date.now();
  const [profiles, readings, use] = await Promise.all([read('/api/switchboard/profiles'), read('/api/quota-readings'), read('/api/usage/quota?days=7')]);
  // A failed read keeps the last good one: the page says how old it is.
  raw = { profiles: profiles ?? raw?.profiles, readings: readings ?? raw?.readings, use: use ?? raw?.use };
  for (const tell of listeners) tell();
}

function subscribe(tell: () => void): () => void {
  listeners.add(tell);
  return () => { listeners.delete(tell); };
}

export function useWeekUse(): WeekUse | null {
  const hub = useHubEverRead();
  const plan = usePlanUsage();
  const now = useSharedNow();
  const kept = useSyncExternalStore(subscribe, () => raw, () => raw);
  useEffect(() => { if (hub) void refreshWeekUse(); }, [hub]);
  const accounts = readProxyAccounts(kept?.profiles, now)?.accounts;
  const use = readQuotaUse(kept?.use);
  return (accounts && accountsWeekUse(withWeek(accounts, readQuotaReadings(kept?.readings), now), use?.read ? use.pace : null, now)) ?? planWeekUse(plan, now);
}
