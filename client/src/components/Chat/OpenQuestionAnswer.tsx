/**
 * How a person answers an open question, in the chat strip and in the bell
 * alike: its options (the recommended one first and green, as on the board's
 * card: `lib/recommendedAnswer.ts`) and, always, an
 * «Other» field for a free answer (Enter sends, whatever the class, and so does its button). Its pictures scroll above
 * the answers, which stay in reach. Touching a picture only opens it: an
 * answer here leaves at once, so it takes the button, never a picture.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import { useAnswerKeys } from '../../hooks/useAnswerKeys';
import { useT } from '../../hooks/useT';
import { useTextDraft } from '../../hooks/useTextDraft';
import { isConsentClass } from '../../lib/answerKeys';
import { ARIA_MOD_ENTER } from '../../lib/shortcutLabel';
import { RECOMMENDED_VARIANT, recommendedFirst } from '../../lib/recommendedAnswer';
import { holdsSecretAnswer } from '../../lib/secretAnswer';
import { questionDraftKey } from '../../state/textDrafts';
import type { OpenQuestion } from '../../types';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { OptionEnter, OptionNumber } from './AnswerHints';
import { SendIconButton } from './SendIconButton';
import { Photo, QuestionImages } from './AskImages';
import { readRecommendation } from './questionAnswers';
import { PHOTO_ROW, optionsInRow } from './askPhotoLayout';

interface Props {
  question: OpenQuestion;
  /** Sends the answer and closes the question; rejects when it did not go. */
  onAnswer: (answer: string) => Promise<void>;
  /** Classes of the wrapper: the strip hides it on a phone until the row opens. */
  className?: string;
  /** Test ids of the option row and of each option (a surface keeps its own hooks). */
  optionsTestId?: string;
  optionTestId?: string;
  /** False where a free field does not fit (a compact card): the options alone. */
  allowOther?: boolean;
  /** The surface is busy with something else: the options stay but do not fire. */
  disabled?: boolean;
  /** False where the pictures have their own button (a row of the bell). */
  pictures?: boolean;
  /** The answer commits the person even without a class that says so (a plan, a landing): Cmd+Enter, never a plain Enter. */
  consent?: boolean;
  /** The explanation of a choice is read under it, not only on hover. */
  explained?: boolean;
}

export function OpenQuestionAnswer({ question: asked, onAnswer, className = '', optionsTestId = 'open-question-options', optionTestId = 'open-question-option', allowOther = true, disabled = false, pictures = true, consent: committing = false, explained = false }: Props) {
  const tr = useT();
  const question = useMemo(() => ({ ...asked, options: recommendedFirst(asked.options, (o) => !!o.recommended) }), [asked]);
  const [busy, setBusy] = useState(false);
  // A card question has no free field and no chat: nothing to keep.
  const secret = useCallback((text: string) => holdsSecretAnswer(question.question, text), [question.question]);
  const [other, setOther, clearOther] = useTextDraft(allowOther ? questionDraftKey(question) : null, '', secret);
  const send = (answer: string) => {
    const text = answer.trim();
    if (busy || disabled || !text) return;
    setBusy(true);
    // Cleared only once the send is confirmed; a failed one leaves the text.
    onAnswer(text).then(() => clearOther()).catch(() => { /* the caller already told the person */ }).finally(() => setBusy(false));
  };
  const rootRef = useRef<HTMLDivElement>(null);
  const consent = committing || isConsentClass(question.class);
  const recommended = question.options.findIndex((o) => readRecommendation(o).isRecommended);
  const at = useAnswerKeys(rootRef, {
    id: question.id,
    recommended: recommended < 0 ? null : recommended,
    consent,
    leaves: true,
    canSend: !!other.trim(),
    busy: busy || disabled,
    onPick: (i) => send(question.options[i]!.label),
    onSend: () => send(other),
  });
  const pictured = pictures && question.options.some((o) => o.image);
  const inRow = pictured && optionsInRow(question);
  const options = question.options.length > 0 && (
    <div className={inRow ? PHOTO_ROW : 'flex flex-wrap gap-2'} data-testid={optionsTestId}>
      {question.options.map((opt, i) => {
        const fill = !!opt.recommended && !busy && !disabled;
        const button = (
          <Button
            key={opt.label}
            variant={opt.recommended ? RECOMMENDED_VARIANT : 'secondary'}
            size="lg"
            className={`min-h-11 max-md:h-auto max-md:whitespace-normal max-md:py-1.5 md:min-h-9 ${pictured && opt.image ? 'w-full' : 'max-md:w-full'} ${explained && opt.description ? 'h-auto! w-full justify-start! whitespace-normal! py-1.5! text-left' : ''}`}
            title={opt.description}
            testId={optionTestId}
            answerAt={i}
            keyShortcuts={consent ? ARIA_MOD_ENTER : i < 9 ? String(i + 1) : undefined}
            trailing={<OptionEnter on={at === i} consent={consent} fill={fill} />}
            onClick={busy || disabled ? false : () => send(opt.label)}
          >
            <OptionNumber at={i} on={at === i} fill={fill} />
            {explained && opt.description ? (
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">{opt.recommended ? `${readRecommendation(opt).label} · ${tr('ask.recommended')}` : opt.label}</span>
                <span className="block text-mini font-normal opacity-75">{opt.description}</span>
              </span>
            ) : opt.recommended ? `${readRecommendation(opt).label} · ${tr('ask.recommended')}` : opt.label}
          </Button>
        );
        return pictured && opt.image ? (
          <div key={opt.label} className={`flex shrink-0 flex-col gap-1.5 ${inRow ? '' : 'w-full'}`}>
            <Photo question={question} image={opt.image} alone={!inRow} />
            {button}
          </div>
        ) : button;
      })}
    </div>
  );
  return (
    <div ref={rootRef} role="group" aria-label={question.question || undefined} className={`flex-col gap-2 outline-none ${className}`} data-testid="open-question-answer">
      {pictures && (pictured || !!question.images?.length) && (
        <div className="min-h-0 overflow-y-auto" data-testid="open-question-pictures">
          <QuestionImages question={question} />
          {pictured && <div className="@container">{options}</div>}
        </div>
      )}
      {!pictured && options}
      {allowOther && <div data-answer-field="" className="relative"><TextField
        value={other}
        onChange={setOther}
        onEnter={() => send(other)}
        placeholder={tr('openQuestion.otherPlaceholder')}
        ariaLabel={tr('openQuestion.other')}
        disabled={busy}
        size="md"
        className={other.trim() ? '[&_input]:pr-10' : undefined}
        testId="open-question-other"
      />
        {/* Inside the field, at its end, as in the chat's: the row is no taller, and under a finger only the area grows to 44. */}
        {other.trim() && (
          <SendIconButton
            tone="send" label={tr('ask.send')} sending={busy} disabled={busy || disabled} onClick={() => send(other)}
            testId="open-question-send" className="tap-expand absolute inset-y-0.5 right-0.5 w-7"
          />
        )}
      </div>}
    </div>
  );
}
