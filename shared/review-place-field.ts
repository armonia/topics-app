/**
 * THE CARD'S `reviewPlace` FIELD: where a review card stands, decided by the server (`review-place.ts`) and only read
 * by everybody else. The words stay with the reader: `key` is an i18n key, `vars` its variables.
 */

export type CardReviewPlace =
  /** A person's turn. `vars.question`, when there, is the asker's own words: show it instead of the key's sentence. `vars.tries`: the launches a stopped card used up. */
  | { section: "you"; reason: { key: string; vars: { question?: string; tries?: string } }; lands: boolean }
  /** It goes on by itself. */
  | { section: "moving"; at: { key: string }; lands: boolean };

/** The pace of the independent review on a board that set none, where a card needs a verdict to land. */
export const VERDICT_REVIEW_MINUTES = 10;

/**
 * DOES THIS CARD WAIT FOR A PERSON? The one question behind every count (board badge, bell, «Tocca a te»). // allow-italian: the name of the section
 * A card in review answers with its place; any other status, or a payload older than the field, with `waitOnPerson`.
 */
export function cardWaitsOnPerson(card: { reviewPlace?: CardReviewPlace | null; waitOnPerson?: unknown }): boolean {
  return card.reviewPlace ? card.reviewPlace.section === "you" : card.waitOnPerson != null;
}
