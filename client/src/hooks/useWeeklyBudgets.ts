/**
 * THE HUB'S WEEKLY BUDGETS, per Topics project (USAGE-33): share of the Claude
 * week used against the cap in force. One shared reading polled once a minute,
 * started by the first subscriber, stopped with the last (as useProjectQuota).
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { WeeklyBudgetRow, WeeklyBudgetsResponse } from '../../../shared/usage-shapes';
import { apiFetch } from '../lib/shell/net';

const POLL_MS = 60_000;

let rows: WeeklyBudgetRow[] | null = null;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

async function read(): Promise<void> {
  try {
    const res = await apiFetch('/api/usage/weekly-budgets');
    if (!res.ok) return;
    rows = ((await res.json()) as WeeklyBudgetsResponse).projects;
    listeners.forEach((cb) => cb());
  } catch { /* keep the last good reading */ }
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  if (listeners.size === 1) {
    void read();
    timer = setInterval(() => { void read(); }, POLL_MS);
  }
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0 && timer) { clearInterval(timer); timer = null; }
  };
}

/** A share of the week as the UI writes it everywhere: whole from 10 up, one decimal below, in the page's locale. */
export function formatPct(n: number): string {
  const locale = typeof document !== 'undefined' ? document.documentElement.lang || undefined : undefined;
  return new Intl.NumberFormat(locale, { maximumFractionDigits: n >= 10 ? 0 : 1 }).format(n);
}

export function useWeeklyBudgets(): WeeklyBudgetRow[] | null {
  return useSyncExternalStore(subscribe, () => rows);
}

/** The row of the project at `path`, null when the hub does not know it. */
export function useWeeklyBudget(path: string | null | undefined): WeeklyBudgetRow | null {
  const all = useWeeklyBudgets();
  return (path && all?.find((r) => r.path === path)) || null;
}

/**
 * The folder whose week `sessionKey` spends, when it is not the chat's own: a
 * card's chat running in an agent home spends its board's week, so its strip
 * is that project's. Read once per session; null while unknown.
 */
export function useSessionBudgetPath(sessionKey: string | null | undefined): string | null {
  const [path, setPath] = useState<{ key: string; path: string | null } | null>(null);
  useEffect(() => {
    if (!sessionKey) return;
    let live = true;
    void apiFetch(`/api/usage/weekly-budgets?session=${encodeURIComponent(sessionKey)}`)
      .then(async (res) => (res.ok ? ((await res.json()) as WeeklyBudgetsResponse).sessionPath ?? null : null))
      .catch(() => null)
      .then((p) => { if (live) setPath({ key: sessionKey, path: p }); });
    return () => { live = false; };
  }, [sessionKey]);
  return sessionKey && path?.key === sessionKey ? path.path : null;
}

/** One of the three answers to the brake; reads again right after. False when the server refused. */
export async function answerWeeklyBudget(hubProject: string, action: 'continue' | 'raise' | 'leave', pct?: number): Promise<boolean> {
  try {
    const res = await apiFetch(`/api/usage/weekly-budgets/${encodeURIComponent(hubProject)}/${action}`, {
      method: 'POST',
      // The server takes these answers from the person only: the mark, and a signature when it asks for one.
      personGesture: true,
      headers: { 'content-type': 'application/json', 'X-Topics-Action-Origin': 'interface' },
      body: JSON.stringify(pct != null ? { pct } : {}),
    });
    await read();
    return res.ok;
  } catch {
    return false;
  }
}
