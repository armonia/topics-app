/** How many cards wait for the person: the number of the Board tile, read the same way. */
import { useBoardWorkCounts } from '../components/Layout/BoardTabCounts';
import { requestBoardTasksRefresh, useBoardTasksError, useBoardTasksLoaded } from '../lib/boardTasksStore';
import type { ReadSource } from '../lib/readState';

export function useCardsWaiting(): number {
  return useBoardWorkCounts().find((count) => count.kind === 'needsYou')?.n ?? 0;
}

/** Whether that number was read: a box that has none may say «nothing waits» only then. */
export function useCardsWaitingSource(): ReadSource {
  const loaded = useBoardTasksLoaded();
  const failed = useBoardTasksError() !== null;
  return { state: failed ? 'failed' : loaded ? 'ok' : 'reading', reread: requestBoardTasksRefresh };
}
