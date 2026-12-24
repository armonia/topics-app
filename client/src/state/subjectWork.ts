import { useMemo } from 'react';
import { useCardOfChat } from '../lib/boardTasksStore';
import { cardWork, type MeterWork } from '../lib/meterReading';
import { useChildRow } from './childWork';

/**
 * The work a row of the column stands for: the card its chat works for
 * or failed at, or the sub-agent it is. `null` for a chat with a person in it: its turn has no
 * estimate and is not a piece of work with a beginning and an end.
 */
export function useSubjectWork(id: string | undefined): MeterWork | null {
  const card = useCardOfChat(id);
  const child = useChildRow(id);
  return useMemo(() => {
    if (card) return cardWork(card);
    if (!child) return null;
    return { clock: { bookedMs: 0, since: child.startedAt, plan: child.estimate ?? null }, state: 'working' };
  }, [card, child]);
}
