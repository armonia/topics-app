/**
 * WHERE A CARD IN REVIEW STANDS, as every surface of the client reads it. The server decides it and sends it as
 * `reviewPlace` (`shared/review-place-field.ts`): here it is only read, so the column, the badge and the bell cannot
 * tell three stories.
 */
import './i18n-board-words';
import type { CardReviewPlace } from '../../../shared/review-place-field';
import { columnOfTask, type WorkflowColumn } from '../../../shared/workflow';
import type { TaskStatus } from '../../../shared/board';
import { waitsOnPerson, type Placed } from './waitsOnPerson';

export { askedWhileWorking } from './reviewPlaceRule';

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

export type { CardReviewPlace } from '../../../shared/review-place-field';

/** What the place says, in the reader's language: the asker's own words when there are some, else the phrase of its key. */
export function reviewPlaceText(place: CardReviewPlace, tr: (key: string, vars?: Record<string, string>) => string): string {
  if (place.section === 'moving') return tr(place.at.key);
  const { question, tries } = place.reason.vars;
  return question?.trim() || (tries ? tr(place.reason.key, { tries }) : tr(place.reason.key));
}

/** Out of launches: the board asks it in its own words, never with the account its ceiling wrote. */
export const isOutOfLaunches = (place: CardReviewPlace | null | undefined): boolean => place?.section === 'you' && place.reason.key === 'board.review.ask.spent';

/** In Progress in the same two parts. `stopped`: the cards whose turn is held on the person right now, said by the socket. */
export function splitWorking<T extends Placed & { id: string; awaitingAnswer?: boolean }>(cards: readonly T[], stopped: ReadonlySet<string>): { yours: T[]; moving: T[] } {
  const yours: T[] = [];
  const moving: T[] = [];
  for (const card of cards) (stopped.has(card.id) || card.awaitingAnswer || waitsOnPerson(card) ? yours : moving).push(card);
  return { yours, moving };
}

/**
 * The column a card is DRAWN in. A card of the CI phase that waits for the person is drawn in Review, under what is up
 * to them: in a column of its own the badge counted it and the section did not. The rest of the phase stays where it is.
 */
export function columnOfCard(columns: readonly WorkflowColumn[], card: Placed & { status: TaskStatus; stage?: string | null }): WorkflowColumn | null {
  return columnOfTask(columns, reviewPlaceOf(card)?.section === 'you' ? { status: card.status } : card);
}
