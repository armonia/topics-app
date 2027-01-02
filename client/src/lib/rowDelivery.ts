/** What the row of a card says of its delivery, as the count of «waits for you» reads it: no text is drawn here. */
import { deliverySections } from '../../../shared/board';
import { cardCommentsFromRow } from '../components/Board/cardComments';
import type { BoardTask, CardComment } from './board';

/**
 * The decision line of a delivery, unless it says there is nothing to decide. It is one line by rule: what an agent
 * writes under it (notes on each point of the feedback) is the card's, not the question's.
 */
export function decisionLine(decision: string | undefined): string | null {
  const line = decision?.trim().split('\n')[0]?.trim();
  return line && !/^nessuna\b/i.test(line) ? line : null; // allow-italian: the fixed words of a technical card
}

/** The delivery the row already carries, split under its headings. */
export function rowDelivery(task: BoardTask) {
  const row = cardCommentsFromRow(task);
  const word = [row?.latest, row?.agentWord].find((c): c is CardComment => c?.kind === 'delivery');
  return word ? deliverySections(word.content) : null;
}
