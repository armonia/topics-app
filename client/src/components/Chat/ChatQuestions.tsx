import type { RefObject } from 'react';
import { QuestionsDeck } from './QuestionsDeck';
import { chatApi } from '../../lib/api';
import { useT } from '../../hooks/useT';
import { useToast } from '../Shared/Toast';
import { answerOpenQuestion } from '../../lib/openQuestionAnswer';
import { traceViewAfterAnswer } from '../../lib/answerViewTrace';
import type { PendingAsk } from '../../state/pendingAsk';
import type { OpenQuestion } from '../../../../shared/open-questions';

interface Props {
  topicId: string;
  sessionKey: string;
  questions: readonly OpenQuestion[];
  ask: PendingAsk | null;
  paneRef: RefObject<HTMLElement | null>;
  sendMessage: Parameters<typeof answerOpenQuestion>[3];
}

/** The deck of one chat: what the agent is waiting on, and where each answer goes. */
export function ChatQuestions({ topicId, sessionKey, questions, ask, paneRef, sendMessage }: Props) {
  const tr = useT();
  const toast = useToast();
  return (
    <QuestionsDeck
      questions={questions}
      blocking={ask ? { ask, sessionKey, onSubmit: async (response) => { await chatApi.toolResponse(sessionKey, ask.toolCallId, response); } } : null}
      onAnswer={async (q, answer) => {
        // The answer names its question and reaches the agent as an ordinary message (it queues behind a running turn and wakes an idle one); the server closes the question when it stores it.
        traceViewAfterAnswer(topicId, () => paneRef.current);
        const sent = await answerOpenQuestion(q, sessionKey, answer, sendMessage);
        if (!sent) {
          toast.error(tr('openQuestion.failed'));
          throw new Error('not sent');
        }
      }}
    />
  );
}
