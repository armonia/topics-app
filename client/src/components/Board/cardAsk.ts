/**
 * WHAT A CARD ASKS, read from the words its writers really use, so the card alone is enough to answer.
 *
 * Three writers put a question on a card: `comment_task` with options (a question block and, sometimes, pictures
 * attached), the server that carries an `ask_user_question` to the thread (`board-ask-routing.ts`: an opening, the
 * pictures by option, the class, one block per question) and `human_ask` (a sentence). Nothing here is guessed: what
 * the text does not say is not drawn.
 */
import { recommendedFirst } from '../../lib/recommendedAnswer';
import { isPreviewablePath } from '../../../../shared/media-kind';
import { CARRIED_QUESTION_OPENINGS, isLandActionLabel, isPublishActionLabel, parseQuestionBlock, parseQuestionBlocks } from '../../../../shared/board';
import type { OpenQuestion } from '../../../../shared/open-questions';
import type { BoardTask } from '../../lib/board';
import { readRecommendation } from '../Chat/questionAnswers';
import { askClassLine, askClassOfText } from '../../../../shared/ask-class';
import { isConsentClass } from '../../lib/answerKeys';
import { cardConsent } from './cardQuestion';

export interface AskOption {
  /** The whole option as it was written: what is sent, because the server matches some of them by value. */
  words: string;
  label: string;
  /** The explanation, when the option carries one. */
  why?: string;
  recommended: boolean;
  /** The picture of this choice. */
  picture?: string;
}

export interface AskStep {
  question: string;
  options: AskOption[];
  /** Money, public, people, irreversible, a plan, a merge, a send (`cardConsent`): it leaves after a pause, and never on a plain Enter. */
  consent: boolean;
  /** Why it is the person's call, when whoever asked or the card says so. */
  askClass?: string | null;
  /** Pictures of the question as a whole. */
  pictures: string[];
}

const PICTURES_TAIL = /\s*Immagini: ((?:.+? = n\. \d+)(?:, .+? = n\. \d+)*)\s*$/; // allow-italian: matched against server text

/** The question without what the server wrote around it, and what those lines said. */
export function readRoutedQuestion(text: string): { question: string; askClass: string | null; pictureOf: ReadonlyMap<string, number> } {
  let rest = text.trim();
  const opening = CARRIED_QUESTION_OPENINGS.find((o) => rest.startsWith(o));
  if (opening) rest = rest.slice(opening.length).trim();
  const askClass = askClassOfText(rest);
  if (askClass) rest = rest.slice(0, -askClassLine(askClass).length).trimEnd();
  const pictures = PICTURES_TAIL.exec(rest);
  if (pictures) rest = rest.slice(0, pictures.index);
  const pictureOf = new Map<string, number>();
  for (const m of (pictures?.[1] ?? '').matchAll(/(?:^|, )(.+?) = n\. (\d+)/g)) pictureOf.set(m[1]!, Number(m[2]) - 1);
  return { question: rest.trim(), askClass, pictureOf };
}

/** `Label (explanation)`: the last bracket of an option, when it closes it and holds more than a mark. */
export function splitExplanation(text: string): { label: string; why?: string } {
  if (!text.endsWith(')')) return { label: text };
  let depth = 0;
  for (let i = text.length - 1; i > 0; i--) {
    if (text[i] === ')') depth++;
    else if (text[i] === '(' && --depth === 0) {
      const label = text.slice(0, i).trim();
      const why = text.slice(i + 1, -1).trim();
      return label && why.length > 3 ? { label, why } : { label: text };
    }
  }
  return { label: text };
}

function readOption(words: string): AskOption {
  const { label, isRecommended } = readRecommendation({ label: words });
  return { words, recommended: isRecommended, ...splitExplanation(label.trim()) };
}

const inOrder = (options: AskOption[]): AskOption[] => recommendedFirst(options, (o) => o.recommended);

/** What an agent asks while it goes on working: the row says each part, so nothing is read out of a text. */
export const readOpenQuestions = (open: readonly OpenQuestion[]): AskStep[] => open.map((q) => ({
  question: q.question,
  options: inOrder(q.options.map((o) => ({
    words: o.label, label: o.label, recommended: o.recommended === true,
    ...(o.description ? { why: o.description } : {}),
    ...(o.image && isPreviewablePath(o.image) ? { picture: o.image } : {}),
  }))),
  consent: isConsentClass(q.class),
  askClass: q.class,
  pictures: (q.images ?? []).filter(isPreviewablePath),
}));

/**
 * WHAT A CARD AT WORK IS STOPPED ON, in words: the question its turn carried to the thread, else the one the server
 * quotes on the row. Null when the row only says it waits: then there is nothing to draw whole.
 */
export function stoppedQuestion(comment: { content: string } | null, detail: string | undefined): string | null {
  const block = comment ? parseQuestionBlocks(comment.content)[0] : undefined;
  return readRoutedQuestion(block?.question ?? detail ?? '').question || null;
}

/** A `human_ask` that came with its answers: the delivery said them, so nothing is read out of its text. */
export const readHumanAsk = (question: string, options: readonly string[], humanAskClass?: string | null): AskStep[] => [{
  question,
  options: inOrder(options.map(readOption)),
  consent: cardConsent({ humanAskClass: humanAskClass ?? null }, options, question),
  askClass: humanAskClass ?? null,
  pictures: [],
}];

/** The questions of a comment, ready to draw. `humanAskClass`: the class of the card, for a question that declares none. */
export function readAsk(comment: { content: string; media?: readonly string[] }, humanAskClass?: string | null): AskStep[] {
  const media = comment.media ?? [];
  const steps = parseQuestionBlocks(comment.content).map((block) => {
    const { question, askClass, pictureOf } = readRoutedQuestion(block.question);
    const options = block.options.map(readOption).map((o) => {
      // The server names the label alone, without the explanation beside it.
      const picture = media[pictureOf.get(o.label) ?? pictureOf.get(o.words) ?? -1];
      return picture && isPreviewablePath(picture) ? { ...o, picture } : o;
    });
    const why = askClass ?? humanAskClass ?? null;
    return { question, options: inOrder(options), consent: cardConsent({ humanAskClass: why }, block.options, null), askClass: why, pictures: [] as string[] };
  });
  const taken = new Set(steps.flatMap((s) => s.options.map((o) => o.picture)));
  // A picture nobody claimed is about the question: it stands beside the first one.
  if (steps[0]) steps[0].pictures = media.filter((m) => isPreviewablePath(m) && !taken.has(m));
  return steps;
}

/**
 * Do the answers of a question of the thread belong to the card? Beside one the card declares or asked at work, only
 * when it asks something itself and offers more than a merge order: an old report that ends with the order to merge
 * would otherwise cover the question that waits. One rule for «For you» and the card of the columns.
 */
export function threadSpeaks(task: Pick<BoardTask, 'humanAsk' | 'openQuestions'>, comment: { content: string } | null | undefined): boolean {
  const block = comment ? parseQuestionBlock(comment.content) : null;
  if (!block?.options.length) return false;
  if (!task.humanAsk?.trim() && !task.openQuestions?.length) return true;
  return block.question.includes('?') && !block.options.every((option) => isLandActionLabel(option) || isPublishActionLabel(option));
}

/**
 * Why sending back comes before approving, when it does. One voice: a card whose question still stands says nothing of
 * the delivery the agent did not make, or the question recommends one thing and the line under it another. Red checks are
 * a fact about the work and are always said (such a card is in no list of the person's).
 */
export function sendBackWhy(card: { asked: boolean; spent: boolean; correctFirst: boolean; unfinished: boolean }): 'unfinished' | 'checksRed' | null {
  if (!card.correctFirst || card.spent) return null;
  if (!card.unfinished) return 'checksRed';
  return card.asked ? null : 'unfinished';
}
