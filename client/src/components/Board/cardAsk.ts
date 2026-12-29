/**
 * WHAT A CARD ASKS, read from the words its writers really use, so the card alone is enough to answer.
 *
 * Three writers put a question on a card: `comment_task` with options (a question block and, sometimes, pictures
 * attached), the server that carries an `ask_user_question` to the thread (`board-ask-routing.ts`: an opening, the
 * pictures by option, the class, one block per question) and `human_ask` (a sentence). Nothing here is guessed: what
 * the text does not say is not drawn.
 */
import { isPreviewablePath } from '../../../../shared/media-kind';
import { parseQuestionBlocks } from '../../../../shared/board';
import type { OpenQuestion } from '../../../../shared/open-questions';
import { readRecommendation } from '../Chat/questionAnswers';
import { isConsentClass } from '../../lib/answerKeys';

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
  /** Money, public, people, irreversible: it leaves after a pause, and never on a plain Enter. */
  consent: boolean;
  /** Pictures of the question as a whole. */
  pictures: string[];
}

/** What the server writes in front of a question it carries to the thread. */
const OPENINGS = ["Domanda a meta' turno:", 'Una sessione di lavoro di questo task chiede:']; // allow-italian: matched against server text
const CLASS_BY_LABEL: Record<string, string> = {
  'da vedere': 'visual', soldi: 'money', pubblico: 'public', persone: 'people', irreversibile: 'irreversible', decisione: 'decision', // allow-italian: matched against server text
};
const CLASS_TAIL = new RegExp(`\\s*Classe: (${Object.keys(CLASS_BY_LABEL).join('|')})\\s*$`); // allow-italian: matched against server text
const PICTURES_TAIL = /\s*Immagini: ((?:.+? = n\. \d+)(?:, .+? = n\. \d+)*)\s*$/; // allow-italian: matched against server text

/** The question without what the server wrote around it, and what those lines said. */
export function readRoutedQuestion(text: string): { question: string; askClass: string | null; pictureOf: ReadonlyMap<string, number> } {
  let rest = text.trim();
  const opening = OPENINGS.find((o) => rest.startsWith(o));
  if (opening) rest = rest.slice(opening.length).trim();
  const cls = CLASS_TAIL.exec(rest);
  if (cls) rest = rest.slice(0, cls.index);
  const pictures = PICTURES_TAIL.exec(rest);
  if (pictures) rest = rest.slice(0, pictures.index);
  const pictureOf = new Map<string, number>();
  for (const m of (pictures?.[1] ?? '').matchAll(/(?:^|, )(.+?) = n\. (\d+)/g)) pictureOf.set(m[1]!, Number(m[2]) - 1);
  return { question: rest.trim(), askClass: cls ? CLASS_BY_LABEL[cls[1]!]! : null, pictureOf };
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

/** The recommended answer first, the others in the order they were asked. */
const recommendedFirst = (options: AskOption[]): AskOption[] =>
  [...options.filter((o) => o.recommended), ...options.filter((o) => !o.recommended)];

/** What an agent asks while it goes on working: the row says each part, so nothing is read out of a text. */
export const readOpenQuestions = (open: readonly OpenQuestion[]): AskStep[] => open.map((q) => ({
  question: q.question,
  options: recommendedFirst(q.options.map((o) => ({
    words: o.label, label: o.label, recommended: o.recommended === true,
    ...(o.description ? { why: o.description } : {}),
    ...(o.image && isPreviewablePath(o.image) ? { picture: o.image } : {}),
  }))),
  consent: isConsentClass(q.class),
  pictures: (q.images ?? []).filter(isPreviewablePath),
}));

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
    return { question, options: recommendedFirst(options), consent: isConsentClass(askClass ?? humanAskClass), pictures: [] as string[] };
  });
  const taken = new Set(steps.flatMap((s) => s.options.map((o) => o.picture)));
  // A picture nobody claimed is about the question: it stands beside the first one.
  if (steps[0]) steps[0].pictures = media.filter((m) => isPreviewablePath(m) && !taken.has(m));
  return steps;
}
