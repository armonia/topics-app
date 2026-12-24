import { cardClock, workedMs, type CardWorkFields } from '../../../../shared/work-measure';
import { useSharedNow } from '../../state/useSharedNow';
import { fmtMs } from './format';

/** Only while the clock runs does it subscribe: a board of closed cards ticks nothing. */
function Running({ card }: { card: CardWorkFields }) {
  return <>{fmtMs(workedMs(cardClock(card), useSharedNow()))}</>;
}

/** How long a card's agent worked, moving while it works. */
export function WorkedTime({ card }: { card: CardWorkFields }) {
  return card.workSince ? <Running card={card} /> : <>{fmtMs(card.agentMs ?? 0)}</>;
}
