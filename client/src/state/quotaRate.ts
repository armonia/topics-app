import { useCallback, useSyncExternalStore } from 'react';
import { useLocale, useT } from '../hooks/useT';
import { readJson } from '../lib/readJson';
import { quotaShare, usageAmount, type UsageFigures } from '../../../shared/usage-amount';

/**
 * How many points of an account's week a dollar of list price takes, over the
 * last 7 days. The server measures it from the quota history; a surface that
 * only knows a list price reads its consumption through this. Kept on the
 * device, so the first frame after a reload already speaks in quota.
 */
const KEY = 'topics.quotaPointsPerUsd';
const REFRESH_MS = 5 * 60_000;

function stored(): number | null {
  try {
    const n = Number(globalThis.localStorage?.getItem(KEY));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

let pointsPerUsd = stored();
let readAt = 0;
const listeners = new Set<() => void>();

/** Also the seam for tests. */
export function adoptQuotaRate(next: number | null): void {
  if (next === pointsPerUsd) return;
  pointsPerUsd = next;
  try {
    if (next === null) globalThis.localStorage?.removeItem(KEY); else globalThis.localStorage?.setItem(KEY, String(next));
  } catch { /* private mode: the rate lives for this page only */ }
  for (const l of listeners) l();
}

function refresh(): void {
  if (Date.now() - readAt < REFRESH_MS) return;
  readAt = Date.now();
  void readJson('/api/usage/quota-rate').then((body) => {
    const n = (body as { pointsPerUsd?: unknown } | null)?.pointsPerUsd;
    // No answer or no reading yet: the last known rate stays, it moves slowly.
    if (typeof n === 'number' && n > 0) adoptQuotaRate(n);
  });
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  refresh();
  return () => { listeners.delete(l); };
}
const snapshot = () => pointsPerUsd;

export function useQuotaRate(): number | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** What a piece of work consumed, as text, for a tooltip or a sentence. Empty when nothing can be told. */
export function useUsageText(): (f: UsageFigures) => string {
  const rate = useQuotaRate();
  const locale = useLocale();
  const tr = useT();
  return useCallback((f) => usageAmount({ pointsPerUsd: rate, ...f }, locale, tr)?.text ?? '', [rate, locale, tr]);
}

/** The bare share («≈12,3%») of a list price in dollars, for a column or a sentence that already says of what. */
export function useQuotaShare(): (usd: number) => string {
  const rate = useQuotaRate();
  const locale = useLocale();
  return useCallback((usd) => (rate === null ? '-' : usd > 0 ? quotaShare(usd * rate, locale) : '0%'), [rate, locale]);
}
