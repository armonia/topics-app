import type { OpenQuestion } from './open-questions';
import { cardWaitsOnPerson, type CardReviewPlace } from './review-place-field';

/** What of a card says how many things it asks. */
export interface TurnCard {
  reviewPlace?: CardReviewPlace | null;
  waitOnPerson?: { reason: string; detail?: string } | null;
  openQuestions?: readonly Pick<OpenQuestion, 'question'>[];
}

/**
 * Does the card wait for the person beside the questions its agent asked while it goes on? A question it is STOPPED on
 * is one more thing to answer; an approval is not: the answers send the work back before anybody can approve it.
 */
export function waitsBesideQuestions(card: TurnCard): boolean {
  if (!cardWaitsOnPerson(card)) return false;
  const open = card.openQuestions ?? [];
  if (open.length === 0) return true;
  return card.waitOnPerson?.reason === 'question' && !open.some((q) => q.question === card.waitOnPerson?.detail);
}

/**
 * HOW MANY THINGS A CARD ASKS THE PERSON: one per question, or one for the card itself. The board's badge, its sections,
 * the bell, the phone and `/api/needs-you` all count with this, so they say one number.
 */
export const cardTurns = (card: TurnCard): number => (card.openQuestions?.length ?? 0) + (waitsBesideQuestions(card) ? 1 : 0);
