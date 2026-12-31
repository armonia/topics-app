/** How many cards wait for the person: the number of the Board tile, read the same way. */
import { useBoardWorkCounts } from '../components/Layout/BoardTabCounts';

export function useCardsWaiting(): number {
  return useBoardWorkCounts().find((count) => count.kind === 'needsYou')?.n ?? 0;
}
