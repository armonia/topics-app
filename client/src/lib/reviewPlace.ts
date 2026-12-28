/**
 * WHERE A CARD IN REVIEW STANDS, as every surface of the client reads it. The server decides it and sends it as
 * `reviewPlace` (`shared/review-place-field.ts`): here it is only read, so the column, the badge and the bell cannot
 * tell three stories.
 */
import { cardWaitsOnPerson, type CardReviewPlace } from '../../../shared/review-place-field';

export type { CardReviewPlace } from '../../../shared/review-place-field';

/**
 * A server older than the field (the moment after an update) sends none. The card is not lost and is not guessed at:
 * it is the person's, with the sentence that is true of any finished work.
 */
const PLACE_UNKNOWN: CardReviewPlace = { section: 'you', reason: { key: 'board.review.ask.approve', vars: {} }, lands: false };

interface Placed { status?: string; archived?: boolean | null; reviewPlace?: CardReviewPlace | null }

/** The place of a card in review, or null for one that is not there (or is archived). */
export function reviewPlaceOf(card: Placed): CardReviewPlace | null {
  if (card.status !== 'review' || card.archived) return null;
  return card.reviewPlace ?? PLACE_UNKNOWN;
}

/** Does this card wait for the person? Every count of the client asks here. */
export function waitsOnPerson(card: Placed & { waitOnPerson?: unknown }): boolean {
  return cardWaitsOnPerson({ reviewPlace: reviewPlaceOf(card), waitOnPerson: card.waitOnPerson });
}

/** What the place says, in the reader's language: the asker's own words when there are some, else the phrase of its key. */
export function reviewPlaceText(place: CardReviewPlace, tr: (key: string) => string): string {
  return place.section === 'you' ? place.reason.vars.question?.trim() || tr(place.reason.key) : tr(place.at.key);
}

/** The Review column's two parts, each in the column's own order. No card is in both, none is left out. */
export function splitReview<T extends Placed>(cards: readonly T[]): { yours: T[]; moving: T[] } {
  const yours: T[] = [];
  const moving: T[] = [];
  for (const card of cards) (reviewPlaceOf(card)?.section === 'moving' ? moving : yours).push(card);
  return { yours, moving };
}
