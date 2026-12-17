/**
 * THE LIVE WEIGHT OF THE CARDS IN FLIGHT, one poll for the whole board.
 *
 * Every card row and the load gauge read the same answer of
 * `/api/usage/live-weights`: a single read every 10 s (the server samples on
 * that beat) while at least one reader is mounted and the page is visible.
 */
import { useSyncExternalStore } from 'react';
import { apiFetch } from '../lib/shell/net';
import { startVisibleInterval } from './documentVisibility';
import type { CardLiveWeight, CardLiveWeightsAnswer } from '../../../shared/card-live-weight';

const POLL_MS = 10_000;

let answer: CardLiveWeightsAnswer | null = null;
let byTask = new Map<string, CardLiveWeight>();
const listeners = new Set<() => void>();
let stop: (() => void) | null = null;

/** Keep a well-formed answer only: a malformed one is no reading. */
export function readLiveWeights(raw: unknown): CardLiveWeightsAnswer | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<CardLiveWeightsAnswer>;
  if (!Array.isArray(r.cards) || !r.cost || typeof r.cost !== 'object') return null;
  const cards = r.cards.filter((c): c is CardLiveWeight => !!c && typeof c.taskId === 'string' && Number.isFinite(c.memMB));
  return { cards, cost: r.cost, intervalMs: Number.isFinite(r.intervalMs) ? r.intervalMs! : POLL_MS };
}

async function read(): Promise<void> {
  try {
    const res = await apiFetch('/api/usage/live-weights');
    if (!res.ok) return;
    const next = readLiveWeights(await res.json());
    if (!next) return;
    answer = next;
    byTask = new Map(next.cards.map((c) => [c.taskId, c]));
    for (const l of listeners) l();
  } catch { /* the last good answer stays */ }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stop) {
    void read();
    stop = startVisibleInterval(() => { void read(); }, POLL_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && stop) { stop(); stop = null; }
  };
}

/** One card's live weight, or null while it was never read. */
export function useCardLiveWeight(taskId: string): CardLiveWeight | null {
  return useSyncExternalStore(subscribe, () => byTask.get(taskId) ?? null, () => null);
}

/** The whole answer: every card in flight and the sampling cost. */
export function useCardLiveWeights(): CardLiveWeightsAnswer | null {
  return useSyncExternalStore(subscribe, () => answer, () => null);
}
