/**
 * DOES THIS CARD WAIT FOR THE PERSON? Every count of the client asks here: the board's badge, the bell, the first part
 * of Review. Apart from `reviewPlace.ts` because the bell is in the app's entry and the board's words are not.
 */
import { cardWaitsOnPerson, type CardReviewPlace } from '../../../shared/review-place-field';

export interface Placed { status?: string; archived?: boolean | null; reviewPlace?: CardReviewPlace | null }

/** In review the server's place answers; without the field (an older server) the card is the person's, as the column shows it. */
export function waitsOnPerson(card: Placed & { waitOnPerson?: unknown }): boolean {
  if (card.status === 'review' && !card.archived && !card.reviewPlace) return true;
  return cardWaitsOnPerson({ reviewPlace: card.status === 'review' ? card.reviewPlace : null, waitOnPerson: card.waitOnPerson });
}
