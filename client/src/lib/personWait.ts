/**
 * IS A WAITING CARD REALLY THE PERSON'S? One answer for the Board button, the bell, the chats, the projects and «Per
 * te» (`cardStanding` calls this), so their numbers cannot drift apart. The judgement is `shared/person-wait.ts`; here
 * the card's fields are read for it. Its words are read for one thing only, whether they can be understood in a list:
 * nothing guesses from them what the card wants.
 */
import { LAND_ACTION_LABEL, PUBLISH_ACTION_LABEL, parseQuestionBlock, parseQuestionBlocks } from '../../../shared/board';
import { notPersonOf, type NotPerson, type PersonWaitFacts } from '../../../shared/person-wait';
import { cardCommentsFromRow } from '../components/Board/cardComments';
import { asksReadably, saidClassOf } from '../components/Board/forYou/forYouText';
import type { BoardTask } from './board';
import { registerPersonRule } from './personRule';
import { isOutOfLaunches } from './reviewPlace';
import { askedWhileWorking, splitReview } from './reviewPlaceRule';
import { decisionLine, rowDelivery } from './rowDelivery';

/** Places of a review card where somebody has to unblock it, not to judge it. */
const STUCK: ReadonlySet<string> = new Set(['run_error', 'bounce_cap', 'land_failed', 'conflict_stuck', 'checks_red']);

/** Does the thread's question offer nothing but the merge orders the server carries out itself? */
function offersOnlyOrders(content: string): boolean {
  const orders: readonly string[] = [LAND_ACTION_LABEL, PUBLISH_ACTION_LABEL];
  const blocks = parseQuestionBlocks(content);
  // The reader drops «publish» from the options: a block left with none is an order only if the text offered it.
  return blocks.length > 0 && blocks.every((b) => (b.options.length ? b.options.every((o) => orders.includes(o)) : content.includes(`- ${PUBLISH_ACTION_LABEL}`)));
}

export const askClassOf = (task: BoardTask): string | null => task.humanAskClass ?? task.openQuestions?.[0]?.class ?? null;

/** The card's fields as the judgement reads them. The server reads the same ones, field by field, in `person_wait.rs`. */
function waitFactsOf(task: BoardTask): PersonWaitFacts {
  // The server's place, read as it is: one older than the field says none, and that stops nothing.
  const place = task.status === 'review' && !task.archived ? task.reviewPlace : null;
  const reason = place?.section === 'you' ? place.reason : null;
  const wait = task.waitOnPerson;
  const noted = (wait?.reason === 'waits' || wait?.reason === 'parked') && !!wait.detail;
  const inFields = !!(task.openQuestions?.length || task.humanAsk?.trim() || task.awaitingAnswer || askedWhileWorking(task));
  // An alarm with its inner figures, written by a sensor. The author has to be there and empty: a server that does not
  // send it takes nothing away from the person.
  // Out of launches is no alarm: nobody starts it again by itself, whoever opened the card.
  const alarm = !isOutOfLaunches(place) && !!task.createdBy?.startsWith('cron:') && task.humanAskAuthor === null && !!task.humanAsk?.trim();
  // The thread is read only where the fields do not answer: this runs for every waiting card at every change.
  const inThread = alarm || !inFields ? cardCommentsFromRow(task)?.questionComment?.content ?? null : null;
  // The note of a wait asks when it has a «?»: a server's or a reviewer's note has none.
  const asked = inFields || wait?.reason === 'question' || (noted && wait.detail!.includes('?')) || !!(inThread && parseQuestionBlock(inThread));
  const at = Date.parse(task.reviewAt ?? task.updatedAt);
  return {
    // A delivery moves the question of a thread into the same field and clears its author: that one is an agent's.
    automatic: alarm && !inThread,
    // The last part of the place's key says why a review card sits there.
    stopped: !!reason && STUCK.has(reason.key.slice(reason.key.lastIndexOf('.') + 1)),
    kind: task.humanAskKind,
    askClass: askClassOf(task),
    asked,
    landOrderOnly: !inFields && !!inThread && offersOnlyOrders(inThread),
    anyQuestion: asked || noted || !!reason?.vars.question || !!decisionLine(rowDelivery(task)?.decision),
    since: Number.isFinite(at) ? at : null,
    readable: () => asksReadably(task),
    saidClass: () => saidClassOf(task),
    unclearUntil: task.unclearUntil ? Date.parse(task.unclearUntil) : null,
  };
}

/** Null: the card is the person's. */
export const whyNotPerson = (task: BoardTask, now: number): NotPerson | null => notPersonOf(waitFactsOf(task), now);
registerPersonRule(whyNotPerson);

/**
 * A Review column by the same rule as the numbers: what is up to somebody comes the person's first, then the cards that
 * do not reach them (`others`, the tail of `yours`). Those stay whole, with their buttons: they are only in no number.
 */
export function splitReviewForPerson(cards: readonly BoardTask[], now: number): { yours: BoardTask[]; moving: BoardTask[]; others: ReadonlySet<string> } {
  const parts = splitReview(cards);
  const others = new Set(parts.yours.filter((card) => whyNotPerson(card, now)).map((card) => card.id));
  const mine = parts.yours.filter((card) => !others.has(card.id));
  return { yours: [...mine, ...parts.yours.filter((card) => others.has(card.id))], moving: parts.moving, others };
}
