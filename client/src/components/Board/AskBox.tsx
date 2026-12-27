import { useMemo } from 'react';
import { QuestionsDeck } from '../Chat/QuestionsDeck';
import { cardQuestion } from './cardQuestion';

/**
 * The one question a card in Review waits on, drawn by the same deck card the
 * chat uses (options, free answer, the same look). Renders nothing when there
 * is no open question, so «needs you» is never claimed without one.
 */
export function AskBox({ question, options, busy, consent, onAnswer }: {
  question: string | null;
  options: readonly string[];
  busy: boolean;
  consent: boolean;
  onAnswer: (option: string) => void;
}) {
  const questions = useMemo(() => (question ? [cardQuestion('task-ask', question, options, true)] : []), [question, options]);
  if (!question) return null;
  return (
    <div data-testid="task-ask-box" className="-mx-2">
      <QuestionsDeck
        questions={questions}
        consent={consent}
        onAnswer={async (_q, answer) => {
          if (busy) throw new Error('busy');
          onAnswer(answer);
        }}
      />
    </div>
  );
}
