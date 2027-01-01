/**
 * Where a card in review stands, as pure reads of the card: what the count of «waits for you» needs, with none of the
 * words `reviewPlace.ts` registers to draw it.
 */
import type { CardReviewPlace } from '../../../shared/review-place-field';
import type { Placed } from './waitsOnPerson';

/**
 * A server older than the field (the moment after an update) sends none. The card is not lost and is not guessed at:
 * it is the person's, with the sentence that is true of any finished work.
 */
const PLACE_UNKNOWN: CardReviewPlace = { section: 'you', reason: { key: 'board.review.ask.approve', vars: {} }, lands: false };

/** The place of a card in review, or null for one that is not there (or is archived). */
export function reviewPlaceOf(card: Placed): CardReviewPlace | null {
  if (card.status !== 'review' || card.archived) return null;
  return card.reviewPlace ?? PLACE_UNKNOWN;
}

/** The Review column's two parts, each in the column's own order. No card is in both, none is left out. */
export function splitReview<T extends Placed>(cards: readonly T[]): { yours: T[]; moving: T[] } {
  const yours: T[] = [];
  const moving: T[] = [];
  for (const card of cards) (reviewPlaceOf(card)?.section === 'moving' ? moving : yours).push(card);
  return { yours, moving };
}

/**
 * What a card asks while it is NOT in review: its agent put a question on it and went on (`ask_open_question`). The
 * card then draws the question and its answers, as one that is up to you does.
 */
export function askedWhileWorking(card: Placed & { openQuestions?: readonly { question: string }[] }): string | null {
  return card.status === 'review' || card.status === 'done' || card.archived ? null : card.openQuestions?.[0]?.question ?? null;
}
