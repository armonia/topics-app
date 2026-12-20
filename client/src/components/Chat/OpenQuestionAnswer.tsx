/**
 * How a person answers an open question, in the chat strip and in the bell
 * alike: its options (the recommended one first in colour) and, always, an
 * «Other» field for a free answer (Enter sends).
 */
import { useState } from 'react';
import { useT } from '../../hooks/useT';
import type { OpenQuestion } from '../../types';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';

interface Props {
  question: OpenQuestion;
  /** Sends the answer and closes the question; rejects when it did not go. */
  onAnswer: (answer: string) => Promise<void>;
  /** Classes of the wrapper: the strip hides it on a phone until the row opens. */
  className?: string;
}

export function OpenQuestionAnswer({ question, onAnswer, className = '' }: Props) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const [other, setOther] = useState('');
  const send = (answer: string) => {
    const text = answer.trim();
    if (busy || !text) return;
    setBusy(true);
    onAnswer(text).then(() => setOther('')).catch(() => { /* the caller already told the person */ }).finally(() => setBusy(false));
  };
  return (
    <div className={`flex-col gap-2 ${className}`} data-testid="open-question-answer">
      {question.options.length > 0 && (
        <div className="flex flex-wrap gap-2" data-testid="open-question-options">
          {question.options.map((opt) => (
            <Button
              key={opt.label}
              variant={opt.recommended ? 'primary' : 'secondary'}
              size="lg"
              className="min-h-11 max-md:w-full md:min-h-9"
              title={opt.description}
              testId="open-question-option"
              onClick={busy ? false : () => send(opt.label)}
            >
              {opt.label}
              {opt.recommended ? ` · ${tr('ask.recommended')}` : ''}
            </Button>
          ))}
        </div>
      )}
      <TextField
        value={other}
        onChange={setOther}
        onEnter={() => send(other)}
        placeholder={tr('openQuestion.otherPlaceholder')}
        ariaLabel={tr('openQuestion.other')}
        disabled={busy}
        size="md"
        testId="open-question-other"
      />
    </div>
  );
}
