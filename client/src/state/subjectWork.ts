import { useMemo } from 'react';
import { useCardOfChat } from '../lib/boardTasksStore';
import { cardWork, childWork, type MeterWork } from '../lib/meterReading';
import { useChildRow } from './childWork';

/**
 * The work a row of the column stands for: the card its chat works for or
 * failed at, or the sub-agent it is. `null` for a chat with a person in it: its
 * turn has no estimate and is not a piece of work with a beginning and an end.
 */
export function useSubjectWork(id: string | undefined): MeterWork | null {
  const card = useCardOfChat(id);
  const child = useChildRow(id);
  return useMemo(() => {
    if (!card) return child && childWork(child);
    const work = cardWork(card);
    // Handed over and not moved yet: the work is over, the row goes back to its last words.
    return work.state === 'done' ? null : work;
  }, [card, child]);
}
