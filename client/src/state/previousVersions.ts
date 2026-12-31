/**
 * Which messages show the older wordings of their report (CHAT-REWRITE-01).
 *
 * Kept here and not in the bubble: the list is virtual, and a row scrolled away
 * and back would close by itself and change height under the reader.
 */
import { useSyncExternalStore } from 'react';

const open = new Set<string>();
const listeners = new Set<() => void>();

export function setPreviousVersionsOpen(messageId: string, value: boolean): void {
  if (value === open.has(messageId)) return;
  if (value) open.add(messageId);
  else open.delete(messageId);
  for (const fn of [...listeners]) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function usePreviousVersionsOpen(messageId: string): boolean {
  return useSyncExternalStore(subscribe, () => open.has(messageId), () => false);
}
