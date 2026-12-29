import { answerOpenQuestion } from '../../lib/openQuestionAnswer';

type AnswerArgs = Parameters<typeof answerOpenQuestion>;

interface DeckAnswer {
  question: AnswerArgs[0];
  answer: string;
  topic: { id: string; sessionKey: string };
  send: NonNullable<AnswerArgs[3]>;
  onFailed: () => void;
}

/**
 * The answer names its question and reaches the agent as an ordinary message (it queues behind a running
 * turn and wakes an idle one); the server closes the question when it stores it. It throws when the message
 * did not leave, so the deck keeps the question open.
 */
export async function answerDeckQuestion({ question, answer, topic, send, onFailed }: DeckAnswer): Promise<void> {
  if (await answerOpenQuestion(question, topic.sessionKey, answer, send)) return;
  onFailed();
  throw new Error('not sent');
}
