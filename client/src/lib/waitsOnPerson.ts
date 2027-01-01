/**
 * DOES THIS CARD WAIT FOR THE PERSON? Every count of the client asks here: the board's badge, the bell, the first part
 * of Review. Apart from `reviewPlace.ts` because the bell is in the app's entry and the board's words are not.
 */
import type { CardWorkFields } from '../../../shared/work-measure';
import { cardWaitsOnPerson, type CardReviewPlace } from '../../../shared/review-place-field';

export interface Placed { status?: string; archived?: boolean | null; reviewPlace?: CardReviewPlace | null }

/** In review the server's place answers; without the field (an older server) the card is the person's, as the column shows it. */
export function waitsOnPerson(card: Placed & { waitOnPerson?: unknown; workHeld?: CardWorkFields['workHeld'] }): boolean {
  // Its agent is stopped on their yes or their answer: `waitOnPerson` does not carry it while the card is in work.
  if (card.status !== 'review' && card.status !== 'done' && !card.archived && card.workHeld && card.workHeld.reason !== 'load') return true;
  if (card.status === 'review' && !card.archived && !card.reviewPlace) return true;
  return cardWaitsOnPerson({ reviewPlace: card.status === 'review' ? card.reviewPlace : null, waitOnPerson: card.waitOnPerson });
}
