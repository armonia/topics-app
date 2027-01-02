/**
 * primaryHoldStore - the boot wait of this server as primary, kept live.
 *
 * Same shape as `machinesStore`: one module store, a GET on the first
 * subscriber and the `primary:hold` frame afterwards. The GET is not optional:
 * the hold starts at boot, usually BEFORE this page's socket opens, so the
 * frame that announced it was sent to nobody. For the same reason a reconnect
 * re-reads: a socket that comes back is very often a server that restarted,
 * which is exactly when a new hold begins.
 */
import { useSyncExternalStore } from 'react';
import { PRIMARY_HOLD_PATH, PRIMARY_HOLD_RELEASE_PATH, type PrimaryHoldStatus } from '../../../shared/primary-hold';
import { subscribeFrames, subscribeReconnect } from '../lib/wsFrameBus';
import { apiFetch } from '../lib/shell/net';
import { readHold, releaseOutcome, type ReleaseOutcome } from './primaryHold';

let hold: PrimaryHoldStatus | null = null;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();
let stopListeners: Array<() => void> = [];

function set(next: PrimaryHoldStatus | null): void {
  if (!next) return;
  hold = next;
  listeners.forEach((cb) => cb());
}

async function load(): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const r = await apiFetch(PRIMARY_HOLD_PATH, { credentials: 'same-origin' });
      if (r.ok) set(readHold(await r.json()));
    } catch {
      // A failed read keeps the last known state: no banner is better than a
      // banner invented from an error, and the next frame or reconnect fixes it.
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

function start(): void {
  stopListeners = [
    subscribeFrames((frame) => set(readHold((frame as { hold?: unknown } | null)?.hold)), {
      types: ['primary:hold'],
    }),
    subscribeReconnect(() => { void load(); }),
  ];
  void load();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  if (listeners.size === 1) start();
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) {
      stopListeners.forEach((stop) => stop());
      stopListeners = [];
    }
  };
}

const snapshot = () => hold;

/** The current hold, or null until the first read answers. */
export function usePrimaryHold(): PrimaryHoldStatus | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Leave the hold by hand. On success the store already holds the ended state. */
export async function releasePrimaryHold(): Promise<ReleaseOutcome> {
  let outcome: ReleaseOutcome = 'failed';
  let body: unknown = null;
  try {
    // The person chose it on the banner: a refusal asks for their signature and retries.
    const r = await apiFetch(PRIMARY_HOLD_RELEASE_PATH, { method: 'POST', credentials: 'same-origin', personGesture: true });
    body = await r.json().catch(() => null);
    outcome = releaseOutcome(r.status, body);
  } catch {
    return 'failed';
  }
  if (outcome === 'released') {
    set(readHold((body as { hold?: unknown }).hold) ?? (hold ? { ...hold, active: false } : null));
  } else if (outcome === 'notWaiting') {
    await load();
  }
  return outcome;
}
