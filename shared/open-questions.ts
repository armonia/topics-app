/** A question the agent pinned above the chat without blocking its turn. */
export interface OpenQuestion {
  id: string;
  topicId: string;
  question: string;
  /** Pictures the question is about, as `ask_user_question` carries them (`shared/ask-images.ts`). */
  images?: string[];
  options: { label: string; description?: string; recommended?: boolean; image?: string }[];
  createdAt: string;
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
