/** Who waits for the person by name. Apart from the rest of the waits: the bell reads it at the start, and theirs is a lazy piece. */
import { useMemo } from 'react';
import { askOfOwner } from '../../../shared/ask-of-owner';
import { useOwnerName } from '../hooks/useOwnerName';
import { useCloseStates } from './closeStates';

/** The chats that wait for the person of this app by name, and for what: one fact for the row, the bell, the Dock and the queue. */
export function useAsksByName(): ReadonlyMap<string, string> {
  const states = useCloseStates();
  const owner = useOwnerName();
  // A string first: a verdict of another chat wakes nobody.
  const key = useMemo(() => JSON.stringify(Object.keys(states).flatMap((id) => { const ask = askOfOwner(states[id], owner); return ask === null ? [] : [[id, ask]]; })), [states, owner]);
  return useMemo(() => new Map(JSON.parse(key) as [string, string][]), [key]);
}
