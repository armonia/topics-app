/** Who waits for the person by name. Apart from the rest of the waits: the bell reads it at the start, and theirs is a lazy piece. */
import { useMemo } from 'react';
import type { CloseState } from '../../../shared/close-state';
import { useOwnerName } from '../hooks/useOwnerName';
import { useCloseStates } from './closeStates';

/**
 * What the chat waits for from the person of this app, in its own words, or null.
 * A person it waits for is written «who: what»: with their name it is their turn,
 * with anybody else's (a colleague, another chat) it is a wait like the others.
 */
export function askOfOwner(state: CloseState | null | undefined, owner: string | null): string | null {
  const first = owner?.trim().split(/\s+/)[0]?.toLocaleLowerCase();
  if (!state || !first) return null;
  for (const w of state.waits) {
    if (w.kind !== 'person') continue;
    const at = w.label.indexOf(':');
    const who = (at < 0 ? w.label : w.label.slice(0, at)).toLocaleLowerCase();
    if (who.split(/[^\p{L}\p{N}]+/u)[0] === first) return at < 0 ? '' : w.label.slice(at + 1).trim();
  }
  return null;
}

/** The chats that wait for the person of this app by name, and for what: one fact for the row, the bell, the Dock and the queue. */
export function useAsksByName(): ReadonlyMap<string, string> {
  const states = useCloseStates();
  const owner = useOwnerName();
  // A string first: a verdict of another chat wakes nobody.
  const key = useMemo(() => JSON.stringify(Object.keys(states).flatMap((id) => { const ask = askOfOwner(states[id], owner); return ask === null ? [] : [[id, ask]]; })), [states, owner]);
  return useMemo(() => new Map(JSON.parse(key) as [string, string][]), [key]);
}
