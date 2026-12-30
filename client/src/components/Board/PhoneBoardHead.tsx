import { useLayoutEffect, useRef, type ReactNode } from 'react';

/**
 * What stays still under the title on a phone's board (the search, the brake):
 * the cards go behind it and on behind the bar (`.board-phone-head`, index.css).
 * Its height is measured, because the brake comes and goes, and written on the
 * board before the paint: the columns give that room back inside their scroll.
 */
export function PhoneBoardHead({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const head = ref.current;
    const board = head?.parentElement;
    if (!head || !board) return;
    const measure = () => board.style.setProperty('--board-head-h', `${head.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(head);
    return () => { observer.disconnect(); board.style.removeProperty('--board-head-h'); };
  }, []);
  return <div ref={ref} data-testid="board-phone-head" className="board-phone-head">{children}</div>;
}
