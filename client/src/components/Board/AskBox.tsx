import { useMemo, useState } from 'react';
import { useT } from '../../hooks/useT';
import '../../lib/i18n-card-words';
import '../../lib/i18n-board-words';
import { answersText } from '../../../../shared/board';
import { QuestionsDeck } from '../Chat/QuestionsDeck';
import { cardQuestion } from './cardQuestion';

interface Asked { question: string; options: readonly string[] }

/**
 * What a card in Review waits on, drawn by the same deck card the
 * chat uses (options, free answer, the same look). Renders nothing when there
 * is no open question, so «needs you» is never claimed without one.
 */
export function AskBox({ taskId, question, options, more, busy, consent, cannotUndo = false, phone, onAnswer }: {
  /** Whose question it is: the half-written answer is kept per card. */
  taskId: string;
  question: string | null;
  options: readonly string[];
  /** The other questions of the same ask: one after the other, and the answers leave together. */
  more: readonly Asked[];
  busy: boolean;
  /** Any of the questions commits the person: the answers leave together. */
  consent: boolean;
  /** The question declares that an answer to it cannot be taken back. */
  cannotUndo?: boolean;
  /** The drawer on a phone is one scroller: the box stands in it, it does not scroll on its own. */
  phone: boolean;
  onAnswer: (answer: string) => void;
}) {
  const tr = useT();
  const steps = useMemo<Asked[]>(() => (question ? [{ question, options }, ...more] : []), [question, options, more]);
  const [given, setGiven] = useState<{ of: string | null; answers: string[] }>({ of: question, answers: [] });
  const answers = given.of === question ? given.answers : [];
  const step = Math.min(answers.length, Math.max(0, steps.length - 1));
  const questions = useMemo(() => {
    const now = steps[step];
    return now ? [cardQuestion(`task-ask:${taskId}${step ? `:${step}` : ''}`, now.question, now.options, true)] : [];
  }, [taskId, steps, step]);
  if (!question) return null;
  return (
    <div data-testid="task-ask-box" className="-mx-2">
      {cannotUndo && <p data-testid="cannot-undo" className="px-2 text-compact font-medium leading-4 text-amber-700 dark:text-amber-400">{tr('board.review.noUndo')}</p>}
      <QuestionsDeck
        questions={questions}
        consent={consent}
        flow={phone ? { more: tr('board.task.readAll'), less: tr('board.task.descLess') } : undefined}
        onAnswer={async (_q, answer) => {
          if (busy) throw new Error('busy');
          const all = [...answers, answer];
          if (all.length < steps.length) { setGiven({ of: question, answers: all }); return; }
          setGiven({ of: question, answers: [] });
          onAnswer(steps.length > 1 ? answersText(steps.map((s, i) => ({ question: s.question, answer: all[i]! }))) : answer);
        }}
      />
    </div>
  );
}
