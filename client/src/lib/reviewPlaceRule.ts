/**
 * Pure reads of where a card stands: what the count of «waits for you» needs of `reviewPlace.ts`, with none of the
 * words `reviewPlace.ts` registers to draw it.
 */
import type { Placed } from './waitsOnPerson';

/** A card of a server older than the field has no place: it is the person's (`reviewPlaceOf`). */
const isMoving = (card: Placed): boolean => card.status === 'review' && !card.archived && card.reviewPlace?.section === 'moving';

/** The Review column's two parts, each in the column's own order. No card is in both, none is left out. */
export function splitReview<T extends Placed>(cards: readonly T[]): { yours: T[]; moving: T[] } {
  const yours: T[] = [];
  const moving: T[] = [];
  for (const card of cards) (isMoving(card) ? moving : yours).push(card);
  return { yours, moving };
}

/**
 * What a card asks while it is NOT in review: its agent put a question on it and went on (`ask_open_question`). The
 * card then draws the question and its answers, as one that is up to you does.
 */
export function askedWhileWorking(card: Placed & { openQuestions?: readonly { question: string }[] }): string | null {
  return card.status === 'review' || card.status === 'done' || card.archived ? null : card.openQuestions?.[0]?.question ?? null;
}
