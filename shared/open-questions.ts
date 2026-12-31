import type { PersonAskClass } from './ask-class';

/** A question the agent pinned above the chat without blocking its turn. */
export interface OpenQuestion {
  id: string;
  topicId: string;
  /** The board card whose agent asks: the question is answered on it, and stays with it when its chat changes. */
  taskId?: string;
  question: string;
  /** The question in one sentence and what a yes does, when its asker said them: otherwise the question is shown whole. */
  short?: string;
  yes?: string;
  /** Why it is the person's call. Absent on rows asked before the class was required. */
  class?: PersonAskClass;
  /** Pictures the question is about, as `ask_user_question` carries them (`shared/ask-images.ts`). */
  images?: string[];
  options: { label: string; description?: string; recommended?: boolean; image?: string }[];
  createdAt: string;
}

/** An answer given on the card that the agent has not received yet. `commentId` names this answering: a changed answer has another. */
export interface OwedAnswer { id: string; question: string; answer: string; commentId: string }

/** The answers owed to an agent, as the one message that hands them over, and the comments it delivers. */
export interface OwedMessage { text: string; commentIds: string[]; answers: OwedAnswer[] }

/** What a card carries of the questions its agent asks while it goes on (`ask_open_question`). Absent when there are none. */
export interface CardAsks {
  /** Asked, and answered on the card. */
  openQuestions?: OpenQuestion[];
  /** Answered on the card, and not received by its agent yet. */
  owedAnswers?: OwedAnswer[];
}

/**
 * What is asked of the person: a choice (the default), free words, a password, something on their phone, something
 * with their hands, or news with nothing to decide (one answer, «I read it», and no place in the counts).
 */
export const ASK_KINDS = ["choice", "open", "password", "phone", "hands", "news"] as const;
export type AskKind = (typeof ASK_KINDS)[number];

/** How a card's question to a person is said, beside its long text. Written by the asker, never read out of it. */
export interface AskAnswers {
  /** The question in one sentence. */
  humanAskShort?: string;
  /** What a yes does, in one sentence. A choice only. */
  humanAskYes?: string;
  humanAskKind?: AskKind;
  /** Questions with the same key are shown together. */
  humanAskTopic?: string;
  /** The answers of a choice, the asker's pick marked. */
  humanAskOptions?: string[];
  /** Who wrote these fields. */
  humanAskBy?: string;
}

/** The same, as a write carries them: sent in the same call as the `humanAsk` they say, replaced with it. */
export interface AskAnswersPatch {
  humanAskShort?: string | null;
  humanAskYes?: string | null;
  humanAskKind?: string | null;
  humanAskTopic?: string | null;
  humanAskOptions?: string[] | null;
}

/** Fewest answers a question on a card offers: with one there is nothing to choose. */
export const CARD_QUESTION_MIN_OPTIONS = 2;

/** Why a card cannot ask this, in words its agent acts on; null when it can. */
export function cardQuestionRefusal(options: OpenQuestion['options']): string | null {
  if (options.length < CARD_QUESTION_MIN_OPTIONS) return 'a question on a card needs 2 to 6 options the person can pick with one click: a free answer is always there. Nothing was asked: ask again with options.';
  if (!options.some((o) => o.recommended)) return 'a question on a card needs one option with recommended: true, the one you go on with meanwhile. Nothing was asked: ask again with your pick.';
  return null;
}

/** WS `open-questions:updated`: the whole open list of the topic. */
export interface WSOpenQuestionsUpdatedMessage {
  type: 'open-questions:updated';
  topicId: string;
  questions: OpenQuestion[];
}

/**
 * How the message that answers a question begins: fixed English, with the short
 * id and the whole text of the question. The client writes it and the server
 * recognises it, so the question closes with the message that answers it.
 */
export function openQuestionAnswerLead(q: Pick<OpenQuestion, 'id' | 'question'>): string {
  return `Answer to open question ${q.id.slice(0, 8)} «${q.question}»:`;
}

/** True when this message answers `q`, also merged with others in one send. */
export function answersOpenQuestion(content: string, q: Pick<OpenQuestion, 'id' | 'question'>): boolean {
  return content.includes(openQuestionAnswerLead(q));
}

const CARD_ANSWERS_HEADING = "answers the person gave to this card's questions (act on them now: once its agent has read them here they are not sent again):";

/** One answer as its agent reads it. The whole line is the receipt: the answering it names, and the words closed by their quote. */
function cardAnswerLine(a: OwedAnswer): string {
  return `  (${a.commentId.slice(0, 8)}) «${a.question}»: ${JSON.stringify(a.answer)}`;
}

/**
 * The answers its agent has not received, as lines for it to read on the card: in `get_task`, before a thread whose length
 * can cut what follows, and in the refusal of a delivery that does not reply to them.
 */
export const cardAnswerLines = (owed: readonly OwedAnswer[] = []): string[] => (owed.length ? [CARD_ANSWERS_HEADING, ...owed.map(cardAnswerLine)] : []);

/** The start of a tool's result that reaches the model whatever its length: the runtimes cut a long one, and the chat keeps it whole. */
const ALWAYS_READ_CHARS = 20_000;

/** The owed answers these results handed to the agent whole. In doubt an answer is not among them, and is sent. */
export function answersReadIn(owed: readonly OwedAnswer[], reads: readonly string[]): OwedAnswer[] {
  return owed.filter((a) => {
    const line = cardAnswerLine(a);
    return a.commentId !== '' && reads.some((text) => text.slice(0, ALWAYS_READ_CHARS).includes(line));
  });
}

/** These answers as one key: a changed answer is another. */
export const answersKey = (answers: readonly OwedAnswer[]): string => answers.map((a) => `${a.id}:${a.commentId}`).join();

/** True when this message carries this very answer, and not an earlier one to the same question. */
export function carriesThisAnswer(content: string, a: Pick<OwedAnswer, 'id' | 'question' | 'answer'>): boolean {
  const said = `${openQuestionAnswerLead(a)} ${a.answer}`;
  return `${content}\n\n`.includes(`${said}\n\n`);
}

/** A message taken apart: what was typed, and the answers to open questions it carries. */
export type OpenQuestionPart =
  | { kind: 'text'; text: string }
  | { kind: 'answer'; lead: string; question: string; answer: string };

// Both wordings (the Italian one was sent before the fixed English text). A lead
// opens the message or follows the blank line that joins queued messages.
const LEAD_START = /(?<=^|\n\n)(?:Answer to open question|Risposta alla domanda aperta) [0-9a-f]{8} «/g;
const PART_SEPARATOR = '\n\n';

/** Where the question's own «»» closes, at or after `from`; -1 when it never does (a cut text). */
function questionEnd(text: string, from: number): number {
  let depth = 1;
  for (let i = from; i < text.length; i++) {
    if (text[i] === '«') depth++;
    else if (text[i] === '»' && --depth === 0) {
      if (text[i + 1] === ':') return i;
      break;
    }
  }
  // Quotes left open inside the question: the first close that ends a lead.
  return text.indexOf('»:', from);
}

/**
 * The parts of a message, in order. The person never sees the lead: every place
 * that shows a message of theirs reads it from here or from `readableAnswers`.
 */
export function splitOpenQuestionAnswers(content: string): OpenQuestionPart[] {
  const text = content.trim();
  const found: { start: number; from: number; end: number }[] = [];
  let past = 0;
  for (const m of text.matchAll(LEAD_START)) {
    if (m.index < past) continue;
    const from = m.index + m[0].length;
    const end = questionEnd(text, from);
    if (end < 0) continue;
    found.push({ start: m.index, from, end });
    past = end;
  }
  const parts: OpenQuestionPart[] = [];
  const typed = text.slice(0, found[0]?.start ?? text.length).trim();
  if (typed) parts.push({ kind: 'text', text: typed });
  found.forEach(({ start, from, end }, i) => {
    parts.push({
      kind: 'answer',
      lead: text.slice(start, end + 2),
      question: text.slice(from, end),
      answer: text.slice(end + 2, found[i + 1]?.start ?? text.length).trim(),
    });
  });
  return parts;
}

export const carriesAnswer = (parts: readonly OpenQuestionPart[]): boolean => parts.some((p) => p.kind === 'answer');

/** The message the agent gets back from its parts: the leads are written again as they were. */
export function joinOpenQuestionParts(parts: readonly OpenQuestionPart[]): string {
  return parts.map((p) => (p.kind === 'answer' ? `${p.lead} ${p.answer}` : p.text)).join(PART_SEPARATOR);
}

/**
 * The same message as plain text, «question → answer», for the places that have
 * no room for the two lines (previews, search, copy, titles). A text cut in the
 * middle of a question loses its lead all the same.
 */
export function readableAnswers(content: string): string {
  if (!content.includes('«')) return content;
  const parts = splitOpenQuestionAnswers(content);
  const last = parts[parts.length - 1];
  const text = carriesAnswer(parts)
    ? parts.map((p) => (p.kind === 'answer' ? `${p.question} → ${p.answer}` : p.text)).join(PART_SEPARATOR)
    : content;
  return last?.kind === 'text' ? text.replace(LEAD_START, '') : text;
}
