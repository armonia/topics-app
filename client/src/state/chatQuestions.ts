/**
 * How many questions each chat has for the person: the ones its agent pinned
 * (`openQuestionsAll`) and the one its turn is stopped on (the attention state
 * `needs-you(question)`, the bell's own source). One count, read by every row,
 * tab and card, so the chip, the bell and the deck above the composer say the
 * same number.
 */
import { createContext, useContext } from 'react';
import { TASK_SUBJECT_PREFIX, TOPIC_SUBJECT_PREFIX } from '../../../shared/attention';
import type { AttentionRows } from './attention';

export interface QuestionCount {
  /** Pinned: the agent goes on working. */
  open: number;
  /** The agent is stopped until the person answers. */
  blocking: number;
}

export type QuestionsByChat = ReadonlyMap<string, QuestionCount>;

export const NO_QUESTIONS: QuestionCount = { open: 0, blocking: 0 };

/** The chats with a question, the ones whose agent is stopped first. Archived and unknown chats never count. */
export function questionsByChat(
  /** The chats of the questions still to answer (`useQuestionsToAnswer`). */
  asked: readonly { question: { topicId: string; taskId?: string; question?: string } }[],
  rows: AttentionRows,
  isLive: (topicId: string) => boolean,
  /** The board's cards: a card's agent stops on the `task:` subject, not on its chat's. */
  cards: readonly { id: string; assignedTopicId?: string | null }[],
  /** The chats that wait for the person by name with no question open (`useAsksByName`): one thing asked each. */
  byName: Iterable<string> = [],
): QuestionsByChat {
  const out = new Map<string, QuestionCount>();
  const add = (topicId: string | null | undefined, kind: keyof QuestionCount) => {
    if (!topicId || !isLive(topicId)) return;
    const n = out.get(topicId) ?? NO_QUESTIONS;
    out.set(topicId, { ...n, [kind]: n[kind] + 1 });
  };
  for (const row of rows.values()) {
    if (row.state !== 'needs-you' || row.reason !== 'question') continue;
    if (row.subject.startsWith(TOPIC_SUBJECT_PREFIX)) add(row.subject.slice(TOPIC_SUBJECT_PREFIX.length), 'blocking');
    else if (row.subject.startsWith(TASK_SUBJECT_PREFIX)) {
      const id = row.subject.slice(TASK_SUBJECT_PREFIX.length);
      // The card is lit by a question its agent did not stop on: that one is in the list already.
      if (asked.some(({ question }) => question.taskId === id && question.question === row.detail)) continue;
      add(cards.find((c) => c.id === id)?.assignedTopicId, 'blocking');
    }
  }
  for (const { question } of asked) add(question.topicId, 'open');
  for (const id of byName) if (!out.has(id)) add(id, 'open');
  return out;
}

/** The questions of several chats together, and which chats have them, the stopped ones first. */
export function sumQuestions(byChat: QuestionsByChat, topicIds: readonly string[]): QuestionCount & { chats: string[] } {
  const sum = { open: 0, blocking: 0, chats: [] as string[] };
  const wanted = new Set(topicIds);
  for (const [id, n] of byChat) {
    if (!wanted.has(id)) continue;
    sum.open += n.open;
    sum.blocking += n.blocking;
    sum.chats.push(id);
  }
  return sum;
}

/** A chat's notification number beside the chip: a 1 lit by the question is the question again, more messages than that are news. */
export const beyondQuestions = (count: number, { blocking }: QuestionCount): number => (blocking > 0 && count <= 1 ? 0 : count);

const NO_CHATS: QuestionsByChat = new Map();
/** Filled by `TabNotificationProvider`, whose bell counts the same list. */
export const ChatQuestionsContext = createContext<QuestionsByChat>(NO_CHATS);

export const useQuestionsByChat = (): QuestionsByChat => useContext(ChatQuestionsContext);

/** Brings a chat in front, where its deck waits above the composer; on the phone the drawer closes too. */
export function openChatWithQuestions(topicId: string): void {
  window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId, mode: 'permanent', reveal: true } }));
}
