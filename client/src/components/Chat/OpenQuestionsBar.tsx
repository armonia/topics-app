/**
 * The questions the agent pinned above the chat, one strip each, stacked under
 * the goal bar (same geometry and surface, `CHAT_STRIP_NEUTRAL`). They hold no
 * turn: the agent keeps working, and one click on an option sends the answer as
 * a normal message from the person, which also wakes an idle agent.
 */
import { useState } from 'react';
import { ChevronRight, MessageCircleQuestion } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { OpenQuestion } from '../../types';
import { CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import { Button } from '../../ui/primitives/Button';

interface Props {
  questions: readonly OpenQuestion[];
  /** Sends the answer to the agent and closes the question; rejects when it did not go. */
  onAnswer: (question: OpenQuestion, answer: string) => Promise<void>;
}

export function OpenQuestionsBar({ questions, onAnswer }: Props) {
  const tr = useT();
  const [pressed, setPressed] = useState<string | null>(null);
  // Phone only: which questions the person opened. On a wide screen all stay open.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => setOpened((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  if (!questions.length) return null;
  const choose = (q: OpenQuestion, label: string) => {
    if (pressed) return;
    setPressed(`${q.id}:${label}`);
    onAnswer(q, label).catch(() => { /* the caller already told the person */ }).finally(() => setPressed(null));
  };
  return (
    <>
      {questions.map((q) => {
        const open = opened.has(q.id);
        return (
          <div
            key={q.id}
            data-testid="open-question"
            role="group"
            aria-label={tr('openQuestion.title')}
            className={`${CHAT_STRIP_NEUTRAL} flex flex-col gap-2 px-2.5 py-2`}
          >
            {/* On a phone a question starts as one row (icon, cut text, option
                count, arrow) and opens on touch, like the goal bar above it. */}
            <button
              type="button"
              onClick={() => toggle(q.id)}
              aria-expanded={open}
              data-testid="open-question-toggle"
              className="flex min-w-0 items-start gap-2 text-left md:cursor-default md:pointer-events-none"
            >
              <MessageCircleQuestion size={13} className="mt-0.5 flex-shrink-0 text-app-text-secondary" aria-hidden="true" />
              <span
                className={`min-w-0 flex-1 text-compact leading-snug text-app-text ${open ? '' : 'truncate md:whitespace-normal'}`}
                data-testid="open-question-text"
              >
                {q.question}
              </span>
              {q.options.length > 0 && (
                <span className="flex-shrink-0 text-mini text-app-text-muted md:hidden" data-testid="open-question-count">{q.options.length}</span>
              )}
              <ChevronRight
                size={13}
                className={`mt-0.5 flex-shrink-0 text-app-text-muted transition-transform md:hidden ${open ? '-rotate-90' : ''}`}
                aria-hidden="true"
              />
            </button>
            {q.options.length > 0 && (
              <div className={`${open ? 'flex' : 'hidden md:flex'} flex-wrap gap-2`} data-testid="open-question-options">
                {q.options.map((opt) => (
                  <Button
                    key={opt.label}
                    variant={opt.recommended ? 'primary' : 'secondary'}
                    size="lg"
                    className="min-h-11 max-md:w-full md:min-h-9"
                    title={opt.description}
                    testId="open-question-option"
                    onClick={pressed ? false : () => choose(q, opt.label)}
                  >
                    {opt.label}
                    {opt.recommended ? ` · ${tr('ask.recommended')}` : ''}
                  </Button>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
