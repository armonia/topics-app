import { stripMarkdown } from '../../lib/stripMarkdown';
import { OpenQuestionAnswer } from '../Chat/OpenQuestionAnswer';
import { cardQuestion } from './cardQuestion';

/**
 * COMPACT CARD, A QUESTION WAITING FOR AN ANSWER: the sentence is always
 * there, because it is what the card is waiting on. Quick replies, when the
 * agent offered usable ones, come with it (the same answer component as the
 * chat deck, without its free field): buttons with no sentence to answer
 * would be worse than none. A question whose only options are the card's own
 * review choices (e.g. «land on main», which the full card draws as a choice
 * row) has no reply buttons here, but the sentence still says what is asked;
 * the choices themselves are one tap away in the drawer. Two lines of
 * question at most.
 */
export function CompactQuestion({ question, options, busy, consent, onAnswer }: {
  question: string;
  options: readonly string[];
  busy: boolean;
  consent: boolean;
  onAnswer: (option: string) => void;
}) {
  const text = stripMarkdown(question);
  return (
    <div className="mt-1 space-y-1" data-testid="card-compact-question">
      <p className="line-clamp-2 break-words text-compact leading-snug text-app-text">{text}</p>
      {options.length > 0 && <div onClick={(e) => e.stopPropagation()}>
        <OpenQuestionAnswer
          question={cardQuestion('card-compact', text, options)}
          allowOther={false}
          disabled={busy}
          consent={consent}
          optionTestId="card-compact-reply"
          onAnswer={async (answer) => { onAnswer(answer); }}
        />
      </div>}
    </div>
  );
}
