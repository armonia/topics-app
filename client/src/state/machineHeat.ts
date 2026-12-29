/**
 * HOW HOT THE SERVER'S COMPUTER IS, as `heat:state` says it
 * (`shared/machine-heat.ts`). A new `turn:snapshot` (the socket reopened) is
 * calm until the server says otherwise.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { subscribeFrames } from '../lib/wsFrameBus';
import { apiFetch } from '../lib/shell/net';
import { CALM_HEAT, type HeatSnapshot } from '../../../shared/machine-heat';
// Loaded with this store, which the column reads at once: a turn's place in line can be said before any chat is drawn.
import './turnQueued';

let current: HeatSnapshot = CALM_HEAT;
const listeners = new Set<() => void>();

function adopt(frame: unknown): void {
  const f = frame as (Partial<HeatSnapshot> & { type?: string }) | null;
  if (f?.type === 'turn:snapshot') {
    if (current === CALM_HEAT) return;
    current = CALM_HEAT;
  } else if (f?.type === 'heat:state' && typeof f.level === 'number') {
    current = { ...CALM_HEAT, ...f };
  } else return;
  for (const cb of listeners) cb();
}

/** Wired at import: the frame a socket gets on opening can arrive before the first reader is drawn. */
subscribeFrames(adopt, { types: ['heat:state', 'turn:snapshot'] });

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function useMachineHeat(): HeatSnapshot {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

/** The clock of the «~4 min» on screen: it moves while the computer is hot, and nothing runs when calm. */
export function useHeatClock(heat: HeatSnapshot): number {
  const [, setBeat] = useState(0);
  const hot = heat.level > 0;
  useEffect(() => {
    if (!hot) return;
    const timer = setInterval(() => setBeat((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, [hot]);
  // eslint-disable-next-line react-hooks/purity -- the clock is the point: heat frames and the beat above re-render it
  return Date.now();
}

async function post(path: string, body: unknown): Promise<Response | null> {
  try {
    return await apiFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    return null;
  }
}

/** «Resume now» for one chat or card. False when the server refused or could not be reached. */
export async function resumeNow(sessionKey: string): Promise<boolean> {
  return (await post('/api/machine/heat/resume', { sessionKey }))?.ok ?? false;
}

/** «Resume now» for everything that is held. */
export async function resumeAllNow(): Promise<boolean> {
  return (await post('/api/machine/heat/resume', { all: true }))?.ok ?? false;
}

/** The owner's answer after ten minutes of heat. False when nothing could be done. */
export async function chooseForHeat(choice: 'pause' | 'leave'): Promise<boolean> {
  const res = await post('/api/machine/heat/choice', { choice });
  if (!res?.ok) return false;
  return ((await res.json().catch(() => null)) as { ok?: boolean } | null)?.ok === true;
}
