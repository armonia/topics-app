import { useLayoutEffect, useState, type RefObject } from 'react';
import { ChevronDown } from 'lucide-react';
import { useT } from '../../hooks/useT';
import '../../lib/i18n-card-words';

/** How far the sign rises above the foot (`-top-2.5`): an answer under it is not in view either. */
const SIGN_RISE_PX = 10;

/**
 * Phone: says how many answers of the question sit under the foot of the drawer. A sign, not a control: it takes
 * no touch, and rides on the upper edge of the foot, out of its flow, so showing it cannot move the count.
 */
export function AnswersBelow({ scrollRef, footHeight }: { scrollRef: RefObject<HTMLDivElement | null>; footHeight: number }) {
  const tr = useT();
  const [below, setBelow] = useState(0);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const count = () => {
      // The same edge whether the sign is up or not: counting cannot flip it.
      const edge = el.getBoundingClientRect().bottom - footHeight - SIGN_RISE_PX;
      const answers = [...el.querySelectorAll('[data-testid="task-ask-box"] [data-answer-option]')];
      setBelow(answers.filter((a) => a.getBoundingClientRect().bottom > edge + 0.5).length);
    };
    count();
    el.addEventListener('scroll', count, { passive: true });
    const ro = new ResizeObserver(count);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => { el.removeEventListener('scroll', count); ro.disconnect(); };
  }, [scrollRef, footHeight]);
  if (below === 0) return null;
  return (
    <div data-testid="task-answers-below"
      className="pointer-events-none absolute -top-2.5 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full border border-app-border bg-elevated px-2 py-0.5 text-mini text-app-text-secondary shadow-sm">
      <ChevronDown className="h-3 w-3" />{tr('board.task.answersBelow', { n: below })}
    </div>
  );
}
