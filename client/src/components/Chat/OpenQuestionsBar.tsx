/**
 * The questions the agent pinned above the chat, one strip each, stacked under
 * the goal bar (same geometry and surface, `CHAT_STRIP_NEUTRAL`). They hold no
 * turn: the agent keeps working, and one click on an option sends the answer as
 * a normal message from the person, which also wakes an idle agent. From three
 * questions up the strip folds into one row («N open questions») that opens a
 * scrolling list, so a pile of questions never takes the chat away.
 */
import { useEffect, useRef, useState } from 'react';
import { ChevronRight, MessageCircleQuestion } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { OpenQuestion } from '../../types';
import { CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import { Button } from '../../ui/primitives/Button';
import { OpenQuestionAnswer } from './OpenQuestionAnswer';

interface Props {
  questions: readonly OpenQuestion[];
  /** Sends the answer to the agent and closes the question; rejects when it did not go. */
  onAnswer: (question: OpenQuestion, answer: string) => Promise<void>;
}

/** From this many open questions the strip folds into one row that opens a list. */
export const OPEN_QUESTIONS_FOLD_AT = 3;

export function OpenQuestionsBar({ questions, onAnswer }: Props) {
  const tr = useT();
  const [listOpen, setListOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  // The bar sits at the end of the transcript, so opening it grows the footer under the composer: bring the list into view.
  useEffect(() => {
    if (listOpen) listRef.current?.scrollIntoView({ block: 'nearest' });
  }, [listOpen]);
  if (!questions.length) return null;
  const strips = questions.map((q) => <QuestionStrip key={q.id} q={q} onAnswer={onAnswer} />);
  if (questions.length < OPEN_QUESTIONS_FOLD_AT) return <>{strips}</>;
  return (
    <div data-testid="open-questions-folded" className="flex flex-col gap-1">
      <div className={`${CHAT_STRIP_NEUTRAL} flex flex-col gap-2 px-2.5 py-1.5`}>
        <Button
          variant="ghost"
          size="compact"
          icon={MessageCircleQuestion}
          expanded={listOpen}
          testId="open-questions-summary"
          className="h-7 min-h-7 w-full min-w-0 justify-start py-0 text-left"
          onClick={() => setListOpen((v) => !v)}
          trailing={<ChevronRight size={13} className={`ml-auto flex-shrink-0 text-app-text-muted transition-transform ${listOpen ? '-rotate-90' : ''}`} aria-hidden="true" />}
        >
          <span className="min-w-0 flex-1 truncate text-compact leading-snug text-app-text">{tr('openQuestion.many', { n: questions.length })}</span>
        </Button>
      </div>
      {listOpen && <div ref={listRef} className="flex max-h-[45vh] flex-col gap-1 overflow-y-auto" data-testid="open-questions-list">{strips}</div>}
    </div>
  );
}

function QuestionStrip({ q, onAnswer }: { q: OpenQuestion; onAnswer: Props['onAnswer'] }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const toggle = () => setOpen((v) => !v);
  const stripRef = useRef<HTMLDivElement>(null);
  // Same reason as the list: an opened question must not stay hidden under the composer.
  useEffect(() => {
    if (open) stripRef.current?.scrollIntoView({ block: 'nearest' });
  }, [open]);
  return (
          <div
            ref={stripRef}
            data-testid="open-question"
            role="group"
            aria-label={tr('openQuestion.title')}
            className={`${CHAT_STRIP_NEUTRAL} flex flex-col gap-2 px-2.5 py-2`}
          >
            {/* On a phone a question starts as one row (icon, cut text, option
                count, arrow) and opens on touch, like the goal bar above it. */}
            <div className="hidden min-w-0 items-start gap-2 md:flex">
              <MessageCircleQuestion size={13} className="mt-0.5 flex-shrink-0 text-app-text-secondary" aria-hidden="true" />
              <span className="min-w-0 flex-1 text-compact leading-snug text-app-text" data-testid="open-question-text">{q.question}</span>
            </div>
            <Button
              variant="ghost"
              size="compact"
              icon={MessageCircleQuestion}
              expanded={open}
              testId="open-question-toggle"
              className="h-auto min-h-7 w-full min-w-0 justify-start py-1 text-left md:hidden"
              onClick={() => toggle()}
              trailing={(
                <>
                  {q.options.length > 0 && <span className="ml-auto text-mini text-app-text-muted" data-testid="open-question-count">{q.options.length}</span>}
                  <ChevronRight size={13} className={`flex-shrink-0 text-app-text-muted transition-transform ${open ? '-rotate-90' : ''}`} aria-hidden="true" />
                </>
              )}
            >
              <span className={`min-w-0 flex-1 text-compact leading-snug text-app-text ${open ? 'whitespace-normal' : 'truncate'}`}>{q.question}</span>
            </Button>
            <OpenQuestionAnswer
              question={q}
              className={open ? 'flex' : 'hidden md:flex'}
              onAnswer={(answer) => onAnswer(q, answer)}
            />
          </div>
  );
}
