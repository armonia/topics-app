/**
 * The seat of the «is this card really yours?» rule (`personWait.ts`) in what loads at startup. The rule and what it
 * reads come in their own chunk, asked for here at once: whoever counts cards before it is in counts none, so no number
 * is ever shown by a looser rule and then corrected.
 */
import { useSyncExternalStore } from 'react';
import type { NotPerson } from '../../../shared/person-wait';
import type { BoardTask } from './board';
import { retryingChunk } from './chunkReloadGuard';

type Rule = (task: BoardTask, now: number) => NotPerson | null;

let rule: Rule | null = null;
const listeners = new Set<() => void>();

export function registerPersonRule(next: Rule): void {
  rule = next;
  listeners.forEach((cb) => cb());
}

/** Null: the card is the person's. Only asked about cards once `usePersonRuleReady` says so. */
export const whyNotPersonNow: Rule = (task, now) => (rule ? rule(task, now) : null);

const load = retryingChunk('personWait', async () => {
  const { whyNotPerson } = await import('./personWait');
  return whyNotPerson;
});

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  // A chunk that cannot be had leaves the cards uncounted: the next subscriber asks again.
  if (!rule) load().catch(() => {});
  return () => { listeners.delete(cb); };
}

const ready = () => rule !== null;

export const usePersonRuleReady = (): boolean => useSyncExternalStore(subscribe, ready, ready);
