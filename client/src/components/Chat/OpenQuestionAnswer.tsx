/**
 * How a person answers an open question, in the chat strip and in the bell
 * alike: its options (the recommended one first and green, as on the board's
 * card: `lib/recommendedAnswer.ts`) and, always, an
 * «Other» field for a free answer (Enter sends). Its pictures scroll above
 * the answers, which stay in reach. Touching a picture only opens it: an
 * answer here leaves at once, so it takes the button, never a picture.
 */
import { useCallback, useMemo, useState } from 'react';
import { useT } from '../../hooks/useT';
import { useTextDraft } from '../../hooks/useTextDraft';
import { RECOMMENDED_VARIANT, recommendedFirst } from '../../lib/recommendedAnswer';
import { holdsSecretAnswer } from '../../lib/secretAnswer';
import { questionDraftKey } from '../../state/textDrafts';
import type { OpenQuestion } from '../../types';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { Photo, QuestionImages } from './AskImages';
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
}

export function OpenQuestionAnswer({ question: asked, onAnswer, className = '', optionsTestId = 'open-question-options', optionTestId = 'open-question-option', allowOther = true, disabled = false, pictures = true }: Props) {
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
  const pictured = pictures && question.options.some((o) => o.image);
  const inRow = pictured && optionsInRow(question);
  const options = question.options.length > 0 && (
    <div className={inRow ? PHOTO_ROW : 'flex flex-wrap gap-2'} data-testid={optionsTestId}>
      {question.options.map((opt) => {
        const button = (
          <Button
            key={opt.label}
            variant={opt.recommended ? RECOMMENDED_VARIANT : 'secondary'}
            size="lg"
            className={`min-h-11 md:min-h-9 ${pictured && opt.image ? 'w-full' : 'max-md:w-full'}`}
            title={opt.description}
            testId={optionTestId}
            onClick={busy || disabled ? false : () => send(opt.label)}
          >
            {opt.label}
            {opt.recommended ? ` · ${tr('ask.recommended')}` : ''}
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
    <div className={`flex-col gap-2 ${className}`} data-testid="open-question-answer">
      {pictures && (pictured || !!question.images?.length) && (
        <div className="min-h-0 overflow-y-auto" data-testid="open-question-pictures">
          <QuestionImages question={question} />
          {pictured && <div className="@container">{options}</div>}
        </div>
      )}
      {!pictured && options}
      {allowOther && <TextField
        value={other}
        onChange={setOther}
        onEnter={() => send(other)}
        placeholder={tr('openQuestion.otherPlaceholder')}
        ariaLabel={tr('openQuestion.other')}
        disabled={busy}
        size="md"
        testId="open-question-other"
      />}
    </div>
  );
}
