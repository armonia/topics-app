/**
 * HOW HOT THE SERVER'S COMPUTER IS, as `heat:state` says it
 * (`shared/machine-heat.ts`). A new `turn:snapshot` (the socket reopened) is
 * calm until the server says otherwise.
 */
import { useSyncExternalStore } from 'react';
import { subscribeFrames } from '../lib/wsFrameBus';
import { apiFetch } from '../lib/shell/net';
import { CALM_HEAT, type HeatSnapshot } from '../../../shared/machine-heat';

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

/** «Resume now» for one chat or card. False when the server refused or could not be reached. */
export async function resumeNow(sessionKey: string): Promise<boolean> {
  try {
    const res = await apiFetch('/api/machine/heat/resume', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionKey }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
