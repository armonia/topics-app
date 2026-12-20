/** A question the agent pinned above the chat without blocking its turn. */
export interface OpenQuestion {
  id: string;
  topicId: string;
  question: string;
  options: { label: string; description?: string; recommended?: boolean }[];
  createdAt: string;
}

/** WS `open-questions:updated`: the whole open list of the topic. */
export interface WSOpenQuestionsUpdatedMessage {
  type: 'open-questions:updated';
  topicId: string;
  questions: OpenQuestion[];
}
