/**
 * The automatic turns the server holds in line because the Mac is full
 * (`server/services/turn-slots.ts`). Each `turn:queue` frame is the whole list,
 * sent on every change and on every connect.
 */
import { useSyncExternalStore } from 'react';
import { subscribeFrames } from '../lib/wsFrameBus';

export type QueueReason = 'ceiling' | 'load' | 'group';

let current = new Map<string, QueueReason>();
const listeners = new Set<() => void>();
let wired = false;

function adopt(frame: unknown): void {
  const f = frame as { type?: string; queued?: Array<{ sessionKey: string; reason: QueueReason }> } | null;
  if (f?.type !== 'turn:queue' || !Array.isArray(f.queued)) return;
  current = new Map(f.queued.map((q) => [q.sessionKey, q.reason]));
  for (const cb of listeners) cb();
}

function subscribe(cb: () => void): () => void {
  if (!wired) {
    wired = true;
    subscribeFrames(adopt, { types: ['turn:queue'] });
  }
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** Why this chat's next turn is waiting, or null when none is. */
export function useQueuedTurn(sessionKey: string): QueueReason | null {
  const read = () => current.get(sessionKey) ?? null;
  return useSyncExternalStore(subscribe, read, read);
}
