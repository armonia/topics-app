/** What a card says in «Per te», read from the same places the card reads it. */
import { offersServerOrder, parseQuestionBlock, pendingQuestionComment, PUBLISH_ACTION_LABEL } from '../../../../../shared/board';
import { asksAlone, splitAsk } from '../../../../../shared/person-wait';
import { lastLaunchCause } from '../../../../../shared/review-place';
import { isDeliverySheetPath, isPreviewablePath } from '../../../../../shared/media-kind';
import type { BoardTask, CardComment } from '../../../lib/board';
import { askedWhileWorking, isOutOfLaunches, reviewPlaceOf, reviewPlaceText } from '../../../lib/reviewPlace';
import { isVideoPath } from '../../../lib/mediaKind';
import { stripMarkdown } from '../../../lib/stripMarkdown';
import { readRoutedQuestion, threadSpeaks } from '../cardAsk';
import { cardCommentsFromRow } from '../cardComments';
import { decisionLine, rowDelivery } from '../../../lib/rowDelivery';
import '../../../lib/i18n-board-words';

export { rowDelivery, splitAsk };

/** `decisionLine` as it is drawn: without its marks. */
export function decisionOf(decision: string | undefined): string | null {
  const line = decisionLine(decision);
  return line ? stripMarkdown(line) : null;
}

type Tr = (key: string, vars?: Record<string, string>) => string;

/** Which of a card's questions is on screen: the declared one, the one in its thread, one asked while at work. */
export type AskSource = 'ask' | 'thread' | 'open';

/**
 * ONE SOURCE FOR THE TITLE, THE ROW AND THE BUTTONS. A card can carry two questions: what is read and what a button
 * answers must be the same one. The declared question wins where it comes with its own sentence or answers; else the
 * thread's (`threadSpeaks`), else one asked at work.
 */
export function forYouSource(task: BoardTask, comment: CardComment | null | undefined = cardCommentsFromRow(task)?.questionComment): AskSource {
  if (isOutOfLaunches(reviewPlaceOf(task))) return 'ask';
  if (task.humanAsk?.trim() && (task.humanAskShort?.trim() || task.humanAskOptions?.length)) return 'ask';
  if (threadSpeaks(task, comment)) return 'thread';
  return task.openQuestions?.length ? 'open' : 'ask';
}

/**
 * Do the card's own sentences (`humanAskShort`, what a yes does) speak of the question on screen? They do of the
 * declared one; with no declared question they were written for the only one the card carries.
 */
export const saidFor = (task: BoardTask, source: AskSource): boolean => source === 'ask' || !task.humanAsk?.trim();

/**
 * The asker's own words for the question on screen: it in one sentence, and what a yes does. A question asked at work
 * (`ask_open_question`) carries them itself; the card's are about the declared one.
 */
export function askersWords(task: BoardTask, source: AskSource): { short?: string; yes?: string } {
  const own = source === 'open' ? task.openQuestions?.[0] : undefined;
  const said = own?.short?.trim() ? own : saidFor(task, source) ? { short: task.humanAskShort, yes: task.humanAskYes } : {};
  return { short: said.short?.trim() || undefined, yes: said.yes?.trim() || undefined };
}

const SPENT_NAME_CHARS = 60;

/** The question of a card out of launches. A long name is shortened, or cut at its first sentence: the question never is. */
function spentTitle(task: BoardTask, tr: Tr): string {
  const place = reviewPlaceOf(task);
  const name = task.text.trim().split(/[.!?…]\s/)[0]!;
  const title = name.length > SPENT_NAME_CHARS ? `${name.slice(0, SPENT_NAME_CHARS).replace(/\s+\S*$/, '')}…` : name;
  return tr('board.forYou.spent', { title, tries: (place?.section === 'you' && place.reason.vars.tries) || '' });
}

/** What the card asks: the question, the one declared to the person, or the delivery's own decision line. */
export function forYouAsk(task: BoardTask, tr: Tr, comment: CardComment | null | undefined = cardCommentsFromRow(task)?.questionComment): string {
  const source = forYouSource(task, comment);
  if (source === 'thread') return stripMarkdown(readRoutedQuestion(threadQuestion(comment)!.question).question);
  if (source === 'open') return stripMarkdown(task.openQuestions![0]!.question);
  const place = reviewPlaceOf(task);
  // Why it stopped comes after the question, without the ceiling's own accounts.
  const cause = isOutOfLaunches(place) ? lastLaunchCause(task.humanAsk) : null;
  if (isOutOfLaunches(place)) return [spentTitle(task, tr), cause && tr('board.forYou.spentWhy', { cause: stripMarkdown(cause) })].filter(Boolean).join(' ');
  if (task.humanAsk?.trim()) return stripMarkdown(task.humanAsk.trim());
  if (place?.section === 'you') {
    return place.reason.vars.question
      ? stripMarkdown(reviewPlaceText(place, tr))
      : stripMarkdown(decisionOf(rowDelivery(task)?.decision) || reviewPlaceText(place, tr));
  }
  return stripMarkdown(askedWhileWorking(task) ?? task.waitOnPerson?.detail ?? '');
}

export const threadQuestion = (comment: CardComment | null | undefined) => (comment ? parseQuestionBlock(comment.content) : null);

/** The note on a waits line can stop mid sentence: it starts mid word, or leaves a quote or a bracket open. */
function isCut(note: string): boolean {
  const open = (a: string, b: string) => note.split(a).length > note.split(b).length;
  return /^\p{Ll}/u.test(note) || open('«', '»') || open('(', ')');
}

/**
 * The title of an ask its asker gave no short sentence: the question that opens it while it can be read alone, else the
 * card's name, and the request then shows the ask whole under it. Never a question torn from what explains it.
 */
export function titleOfAsk(name: string, ask: string): string {
  return asksAlone(ask) ? splitAsk(ask).title : ask.includes('?') ? name : ask;
}

/** The row's words and the request's title, one function for both: the one sentence the asker wrote, else the question whole, never a cut one. */
export function forYouTitle(task: BoardTask, tr: Tr, comment: CardComment | null | undefined = cardCommentsFromRow(task)?.questionComment): string {
  // A short sentence rewrites its own question: over another one it would not be what is answered.
  const { short } = askersWords(task, forYouSource(task, comment));
  if (short) return short;
  if (isOutOfLaunches(reviewPlaceOf(task))) return spentTitle(task, tr);
  const ask = forYouAsk(task, tr, comment);
  return !ask || isCutNote(task, ask) ? task.text : titleOfAsk(task.text, ask);
}

/** Is what the card asks the note of a wait, cut mid sentence? */
function isCutNote(task: BoardTask, ask: string): boolean {
  const note = task.waitOnPerson?.reason === 'waits' && !task.humanAsk?.trim() ? task.waitOnPerson.detail : null;
  return !!note && stripMarkdown(note) === ask && isCut(ask);
}

/** Is the card's row a comment that offers an order of the server, and not a question of its own? `waits_on_order` in Rust. */
function waitsOnOrder(task: BoardTask, comment: CardComment | null | undefined): boolean {
  const source = forYouSource(task, comment);
  if (source === 'open' || (source === 'ask' && task.humanAsk?.trim())) return false;
  // A card in another column draws no thread, and waits on its question all the same.
  const drawn = task.status === 'in_progress' || task.status === 'review';
  const asked = drawn ? comment : pendingQuestionComment(task.recentComments ?? []);
  const block = asked && parseQuestionBlock(asked.content);
  // The reader drops «publish» from the options: that one is read in the text.
  return !!block && (offersServerOrder(block.options) || asked.content.includes(`- ${PUBLISH_ACTION_LABEL}`));
}

/**
 * Does the row say what is asked? With the sentence its asker wrote, or with a question that opens the text and stands by
 * itself. Otherwise the title is the card's name, or a sentence torn from the one that explains it. A plan and a merge
 * order are not read as questions: they say what they are by their answers.
 */
export function asksReadably(task: BoardTask): boolean {
  if (isOutOfLaunches(reviewPlaceOf(task))) return true;
  const comment = cardCommentsFromRow(task)?.questionComment;
  if (askersWords(task, forYouSource(task, comment)).short) return true;
  if (waitsOnOrder(task, comment)) return true;
  // The sentence of a place («do you approve it?») is the board's, not the asker's: no words for it.
  const ask = forYouAsk(task, () => '', comment);
  return asksAlone(ask) && !isCutNote(task, ask);
}

/** The class the question on screen says of itself: one asked at work in its field, one of the thread in its last line. */
export function saidClassOf(task: BoardTask): string | null | undefined {
  const comment = cardCommentsFromRow(task)?.questionComment;
  const source = forYouSource(task, comment);
  if (source === 'open') return task.openQuestions![0]!.class;
  return source === 'thread' ? readRoutedQuestion(threadQuestion(comment)!.question).askClass : null;
}

/** A delivery sheet drawn by the server and attached by hand, outside the folder `isDeliverySheetPath` knows. */
export const isAttachedSheet = (path: string): boolean => /\/scheda\.svg$/i.test(path);

/** The card's pictures, clips first (a question about a clip is judged on the clip), then the cover, then the rest. */
export function forYouPictures(task: BoardTask): string[] {
  const asked = (task.openQuestions ?? []).flatMap((q) => [...(q.images ?? []), ...(q.options ?? []).map((o) => o.image)]);
  const own = [task.previewImage, ...(task.previewImages ?? []), ...asked].filter((p): p is string => !!p && isPreviewablePath(p) && !isDeliverySheetPath(p) && !isAttachedSheet(p));
  return [...new Set(own)].sort((a, b) => Number(isVideoPath(b)) - Number(isVideoPath(a)));
}

/** The date on a card: its question's, else its delivery's, else the last time it moved. */
export const waitingSince = (task: BoardTask): string =>
  task.openQuestions?.[0]?.createdAt ?? task.reviewAt ?? task.updatedAt;

/** The pictures somebody attached to the question itself: the only ones a choice shows beside it. */
export function askedPictures(task: BoardTask, comment: CardComment | null | undefined): string[] {
  const open = (task.openQuestions ?? []).flatMap((q) => [...(q.images ?? []), ...(q.options ?? []).map((o) => o.image)]);
  const own = [...(threadQuestion(comment) ? comment!.media ?? [] : []), ...open]
    .filter((p): p is string => !!p && isPreviewablePath(p) && !isDeliverySheetPath(p) && !isAttachedSheet(p));
  return [...new Set(own)].sort((a, b) => Number(isVideoPath(b)) - Number(isVideoPath(a)));
}

/**
 * A project by name. Where two share it the server tells them apart with the board's code (`name (code)`): here the
 * folder that holds it does, a word a person knows.
 */
export function plainProjectName(id: string, name: string, path: string | null | undefined): string {
  const code = ` (${id})`;
  if (!name.endsWith(code)) return name;
  const base = name.slice(0, -code.length);
  const folder = path?.split('/').filter(Boolean).at(-2);
  return folder ? `${base} (${folder})` : base;
}
