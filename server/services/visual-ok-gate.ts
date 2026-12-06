/**
 * A UI card does not land without a person's sight-ok.
 *
 * 2026-12-06: a conductor approved and merged a UI card with a green CI, no
 * photo and no person's ok, although the brief said "do not merge without the
 * sight-ok". The rule lived in prose and did not hold; this is the check.
 *
 * A card needs the ok when it touches `client/src` or its brief asks for one
 * ("ok a vista"). The ok is any person's word in the thread after the card
 * entered review. A person's own click in the interface is that ok by itself
 * (`byPerson`), so only an approval coming through the API is held.
 */
import { isPersonSpeech } from "../../shared/board";

export interface VisualOkComment {
  author?: string | null;
  kind?: string | null;
  createdAt?: string | null;
  quiet?: boolean | null;
}

const SIGHT_OK_RE = /\bok a vista\b/i;
const UI_PATH_RE = /^client\/src\//;

/** True when the card is one a person must look at before it lands. */
export function needsSightOk(brief: string, files: readonly string[] | null): boolean {
  if (SIGHT_OK_RE.test(brief)) return true;
  return (files ?? []).some((f) => UI_PATH_RE.test(f));
}

/** True when a person spoke on the card after the delivery entered review. */
export function hasSightOk(reviewAt: string | null | undefined, thread: ReadonlyArray<VisualOkComment>): boolean {
  return thread.some((c) => isPersonSpeech(c) && (!reviewAt || (!!c.createdAt && c.createdAt >= reviewAt)));
}

/** The reason to hold the land, or `null` when it may go ahead. */
export function visualOkHold(args: {
  brief: string;
  files: readonly string[] | null;
  reviewAt?: string | null;
  thread: ReadonlyArray<VisualOkComment>;
  byPerson: boolean;
}): string | null {
  if (args.byPerson) return null;
  if (!needsSightOk(args.brief, args.files)) return null;
  if (hasSightOk(args.reviewAt, args.thread)) return null;
  return "this card touches the interface or asks for a sight-ok: it stays in review until a person writes their ok on it";
}
