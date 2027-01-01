/** What a card says in «Per te», read from the same places the card reads it. */
import { isLandActionLabel, isPublishActionLabel, parseQuestionBlock } from '../../../../../shared/board';
import { isDeliverySheetPath, isPreviewablePath } from '../../../../../shared/media-kind';
import type { BoardTask, CardComment } from '../../../lib/board';
import { askedWhileWorking, reviewPlaceOf, reviewPlaceText } from '../../../lib/reviewPlace';
import { isVideoPath } from '../../../lib/mediaKind';
import { stripMarkdown } from '../../../lib/stripMarkdown';
import { readRoutedQuestion } from '../cardAsk';
import { cardCommentsFromRow } from '../cardComments';
import { decisionLine, rowDelivery } from '../../../lib/rowDelivery';

export { rowDelivery };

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
  if (task.humanAsk?.trim() && (task.humanAskShort?.trim() || task.humanAskOptions?.length)) return 'ask';
  if (threadSpeaks(task, comment)) return 'thread';
  return task.openQuestions?.length ? 'open' : 'ask';
}

/**
 * A question of the thread is the card's when it offers answers. Beside one the card declares or asked at work, only
 * when it asks something itself and offers more than a merge order: an old report that ends with the order to merge
 * would otherwise cover the question that waits.
 */
function threadSpeaks(task: BoardTask, comment: CardComment | null | undefined): boolean {
  const block = threadQuestion(comment);
  if (!block?.options.length) return false;
  if (!task.humanAsk?.trim() && !task.openQuestions?.length) return true;
  return block.question.includes('?') && !block.options.every((option) => isLandActionLabel(option) || isPublishActionLabel(option));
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

/** What the card asks: the question, the one declared to the person, or the delivery's own decision line. */
export function forYouAsk(task: BoardTask, tr: Tr, comment: CardComment | null | undefined = cardCommentsFromRow(task)?.questionComment): string {
  const source = forYouSource(task, comment);
  if (source === 'thread') return stripMarkdown(readRoutedQuestion(threadQuestion(comment)!.question).question);
  if (source === 'open') return stripMarkdown(task.openQuestions![0]!.question);
  if (task.humanAsk?.trim()) return stripMarkdown(task.humanAsk.trim());
  const place = reviewPlaceOf(task);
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
 * THE SENTENCE THAT ASKS: the last one ending in a question mark, and the rest of the text apart. Nothing is rewritten
 * and nothing is lost; a text with no question mark is left whole.
 */
export function splitAsk(ask: string): { title: string; lead: string | null } {
  const sentences = ask.split(/(?<=[.!?])\s+/);
  const at = sentences.findLastIndex((s) => s.trim().endsWith('?'));
  if (at < 0 || sentences.length < 2) return { title: ask, lead: null };
  return { title: sentences[at]!, lead: sentences.filter((_, i) => i !== at).join(' ') };
}

/**
 * Questions whose object is a bare pronoun: they say nothing away from the text around them. By shape, with no list of
 * verbs: an Italian «la»/«le» is a pronoun before a word in -o (an article there takes -a, -e or -i, bar four nouns), a
 * «lo» is one where the article would be «il». «Lo sposto» reads as an article and stays a question.
 */
const BARE_OBJECT: readonly RegExp[] = [
  /^(?:(?:me|te|ce|ve) (?:lo|la|li|le)|li|l[ae] (?!(?:mano|foto|moto|radio)\b)\p{L}+o|lo (?!s[^aeiou]|z|gn|ps|x|y|i[aeiou])\p{L}+)(?!\p{L})/iu, // allow-italian: the shape of Italian pronouns
  /^(?:shall|should|can|may|do) i \p{L}+ (?:it|them)\b/iu,
];
const MIN_WORDS = 5;

/** Can the question be read alone in a list? */
const standsAlone = (question: string): boolean =>
  !question.trim().endsWith('?') || (question.trim().split(/\s+/).length >= MIN_WORDS && !BARE_OBJECT.some((shape) => shape.test(question.trim())));

/**
 * The title of an ask its asker gave no short sentence: the question while it can be read alone, else the card's name,
 * and the request then shows the ask whole under it.
 */
export function titleOfAsk(name: string, ask: string): string {
  const { title } = splitAsk(ask);
  return standsAlone(title) ? title : name;
}

/** The row's words and the request's title, one function for both: the one sentence the asker wrote, else the question whole, never a cut one. */
export function forYouTitle(task: BoardTask, tr: Tr, comment: CardComment | null | undefined = cardCommentsFromRow(task)?.questionComment): string {
  // A short sentence rewrites its own question: over another one it would not be what is answered.
  const { short } = askersWords(task, forYouSource(task, comment));
  if (short) return short;
  const ask = forYouAsk(task, tr, comment);
  const note = task.waitOnPerson?.reason === 'waits' && !task.humanAsk?.trim() ? task.waitOnPerson.detail : null;
  return !ask || (note && stripMarkdown(note) === ask && isCut(ask)) ? task.text : titleOfAsk(task.text, ask);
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
