/**
 * THE CHATS WAITING THEIR PLACE ON THE MACHINE.
 *
 * Mirror of the server's turn ceiling (`server/services/turn-ceiling.ts`): a
 * turn that starts by itself (resume, wake, cron, sub-agent) waits while the
 * Mac is full. `turn:queued` says it per chat; a new `turn:snapshot` (the
 * socket reopened) empties the list, which the server then sends again.
 */
import { useSyncExternalStore } from 'react';
import { subscribeFrames } from '../lib/wsFrameBus';

/** Session to the name of the server's computer. */
const queued = new Map<string, string>();
const listeners = new Set<() => void>();
let wired = false;

function adopt(frame: unknown): void {
  const f = frame as { type?: string; sessionKey?: string; queued?: boolean; machine?: string } | null;
  if (f?.type === 'turn:snapshot') {
    if (queued.size === 0) return;
    queued.clear();
  } else if (f?.type === 'turn:queued' && typeof f.sessionKey === 'string') {
    if (queued.has(f.sessionKey) === !!f.queued) return;
    if (f.queued) queued.set(f.sessionKey, f.machine ?? 'computer');
    else queued.delete(f.sessionKey);
  } else return;
  for (const cb of listeners) cb();
}

function wire(): void {
  if (wired) return;
  wired = true;
  subscribeFrames(adopt, { types: ['turn:queued', 'turn:snapshot'] });
}

/** Wired at import: a frame can arrive before the first chat that reads it is drawn. */
wire();

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** The computer's name while the chat waits, null when it does not. */
export function useTurnQueued(sessionKey: string | null): string | null {
  return useSyncExternalStore(subscribe, () => (sessionKey ? queued.get(sessionKey) ?? null : null), () => null);
}

/** @internal Test seam: feed a frame as the socket would. */
export const _adoptForTests = adopt;
/** @internal Test seam: what a mounted line would read. */
export const _readForTests = (sessionKey: string): boolean => queued.has(sessionKey);
