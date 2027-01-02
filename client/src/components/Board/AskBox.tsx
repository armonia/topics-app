import { useMemo, useState } from 'react';
import { useT } from '../../hooks/useT';
import '../../lib/i18n-card-words';
import '../../lib/i18n-board-words';
import { answersText } from '../../../../shared/board';
import { QuestionsDeck } from '../Chat/QuestionsDeck';
import type { AskStep } from './cardAsk';
import { AnswerButtons } from './AnswerButtons';
import { Receipt } from './ReviewFace';
import { HOLD_MS, useDecision, useUnsentAt } from '../../state/cardDecisions';
import { ENTER, MOD_ENTER } from '../../lib/shortcutLabel';

/**
 * What a card in Review waits on, drawn by the same deck card the
 * chat uses (options, free answer, the same look). Renders nothing when there
 * is no open question, so «needs you» is never claimed without one.
 */
export function AskBox({ taskId, steps, busy, classOfCard, phone, onAnswer }: {
  /** Whose question it is: the half-written answer is kept per card. */
  taskId: string;
  /** The questions of one ask, one after the other: their answers leave together (`drawerAsk`). */
  steps: readonly AskStep[];
  busy: boolean;
  classOfCard?: string | null;
  /** The drawer on a phone is one scroller: the box stands in it, it does not scroll on its own. */
  phone: boolean;
  /** The words that leave, those of each question on its own, and the choice as a person reads it. */
  onAnswer: (answer: string, each: readonly string[], said: string) => void;
}) {
  const tr = useT();
  const question = steps[0]?.question ?? null;
  const [given, setGiven] = useState<{ of: string | null; answers: string[] }>({ of: question, answers: [] });
  const answers = given.of === question ? given.answers : [];
  const step = Math.min(answers.length, Math.max(0, steps.length - 1));
  const now = steps[step];
  // The choice and what it means travel apart, so the explanation reads under the choice; what leaves is the whole option.
  const questions = useMemo(() => (now ? [{
    id: `task-ask:${taskId}${step ? `:${step}` : ''}`, topicId: '', question: now.question, createdAt: '',
    // No key takes an answer that cannot be taken back by itself.
    options: now.options.map((o) => ({ label: o.label, description: o.why, recommended: o.recommended && (now.askClass ?? classOfCard) !== 'irreversible' })),
  }] : []), [taskId, now, step, classOfCard]);
  // The same decision as «For you» and the card of the columns: one per card, whichever of them took it.
  const decision = useDecision(taskId);
  const lostAt = useUnsentAt(taskId, now?.options ?? []);
  if (!question) return null;
  const receipt = decision && <Receipt decision={decision} onChange={() => {}} />;
  const cannotUndo = (now?.askClass ?? classOfCard) === 'irreversible';
  return (
    <div data-testid="task-ask-box" className="-mx-2">
      {cannotUndo && !now?.options.length && <p data-testid="cannot-undo" className="px-2 text-compact font-medium leading-4 text-amber-700 dark:text-amber-400">{tr('board.review.noUndo')}</p>}
      <QuestionsDeck
        questions={questions}
        consent={steps.some((s) => s.consent)}
        renderOptions={({ pick, at, consent, busy: held }) => (
          // The same buttons as «For you» and the card of the columns. Inside the box, right under the question.
          <>
          {cannotUndo && !decision && <p data-testid="cannot-undo" className={`mb-1.5 text-compact font-medium leading-4 text-amber-700 dark:text-amber-400 ${phone ? 'in-data-[keyboard=open]:hidden' : ''}`}>{tr('board.review.noUndo')}</p>}
          {receipt || <AnswerButtons
            key={`${step}:${now?.question}`}
            neutral={cannotUndo} lostAt={lostAt}
            answers={(now?.options ?? []).map((o, i) => ({ id: String(i), label: o.label, why: o.why, recommended: o.recommended, testId: 'open-question-option', onPick: () => pick(o.label) }))}
            marked={at} enter={consent ? MOD_ENTER : ENTER} busy={held} onPicture={() => {}}
          />}
          </>
        )}
        flow={phone ? { more: tr('board.task.readAll'), less: tr('board.task.descLess'), warning: cannotUndo && !decision && now?.options.length ? <b className="text-compact font-medium text-amber-700 dark:text-amber-400">{tr('board.review.noUndo')}. </b> : undefined } : undefined}
        onAnswer={async (_q, answer) => {
          if (busy || decision) throw new Error('busy');
          const all = [...answers, now?.options.find((o) => o.label === answer)?.words ?? answer];
          if (all.length < steps.length) { setGiven({ of: question, answers: all }); return; }
          setGiven({ of: question, answers: [] });
          onAnswer(steps.length > 1 ? answersText(steps.map((s, i) => ({ question: s.question, answer: all[i]! }))) : all[0]!, all,
            steps.length > 1 ? tr('board.review.allAnswered', { n: steps.length }) : answer);
        }}
      />
      {!now?.options.length && receipt}
      {lostAt >= 0 && !decision && <p role="status" data-testid="answer-unsent" className="px-2 text-compact font-medium leading-4 text-amber-700 dark:text-amber-400">{tr('board.review.confirmUnsent')}</p>}
      {!decision && <p data-testid="task-ask-leaves" className="px-2 pt-1 text-compact leading-4 text-app-text-tertiary">{tr('board.forYou.leaves', { n: String(HOLD_MS / 1000) })}</p>}
    </div>
  );
}
