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

const DAY_MS = 24 * 60 * 60_000;

/** A raised cap in its last day: the person is asked before the agents stop, not after. A lowered one ends in silence. */
export function isRaiseExpiring(row: WeeklyBudgetRow, now: number): boolean {
  const left = (row.raisedUntil ?? now) - now;
  return row.capPct > row.baseCapPct && left > 0 && left <= DAY_MS;
}

/** The caps offered at any time, in percent of the week, with the one in force among them. */
export function capSteps(current: number): number[] {
  return [...new Set([5, 10, 20, 30, 50, 75, 100, current])].sort((a, b) => a - b);
}

/** What to say for an answer that did not pass: a `person_only` refusal is not the network's fault. */
export const WEEKLY_ANSWER_ERROR = { person_only: 'weeklyBudget.personOnly', failed: 'weeklyBudget.strip.failed' } as const;
export type WeeklyAnswerOutcome = 'ok' | keyof typeof WEEKLY_ANSWER_ERROR;

/** `renew` is a raise kept for the week after the one it expires in. */
export type WeeklyAnswer = 'continue' | 'raise' | 'renew' | 'leave';

/** A person's answer to the brake, or their change of the cap; reads again right after. */
export async function answerWeeklyBudget(hubProject: string, action: WeeklyAnswer, pct?: number): Promise<WeeklyAnswerOutcome> {
  try {
    const res = await apiFetch(`/api/usage/weekly-budgets/${encodeURIComponent(hubProject)}/${action === 'renew' ? 'raise' : action}`, {
      method: 'POST',
      // The server takes these answers from the person only: the mark, and a signature when it asks for one.
      personGesture: true,
      headers: { 'content-type': 'application/json', 'X-Topics-Action-Origin': 'interface' },
      body: JSON.stringify({ pct, renew: action === 'renew' || undefined }),
    });
    const refusal = res.ok ? null : ((await res.json().catch(() => null)) as { code?: unknown } | null);
    await read();
    if (res.ok) return 'ok';
    return refusal?.code === 'person_only' ? 'person_only' : 'failed';
  } catch {
    return 'failed';
  }
}
