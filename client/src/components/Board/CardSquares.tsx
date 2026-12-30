/**
 * WHAT IS FOLDED STAYS IN SIGHT, as one square per card: the cards of a closed
 * group, of a version, of a folded project, of a whole project at a glance.
 * Opening it turns the squares into rows (`useZoomFlight`), so no card ever
 * comes from nowhere.
 *
 * With `onOpen` a square opens its card. They are one stop of the Tab key: the
 * arrows move among them, and each says its title and how it stands.
 */
import '../../lib/i18n-board-words';
import { memo, useMemo, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { byTone, cardTone, SQUARE_GAP } from './overviewModel';
import { TONE_SQUARE } from './toneSquareClass';
import type { OpenTask } from './constants';

const NONE: ReadonlySet<string> = new Set();
const STEP: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

function move(e: KeyboardEvent<HTMLElement>): void {
  const all = [...e.currentTarget.querySelectorAll<HTMLElement>('button')], at = all.indexOf(e.target as HTMLElement);
  const to = e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : STEP[e.key] ? at + STEP[e.key]! : -1;
  if (at === -1 || !all[to]) return;
  e.preventDefault();
  // The board's own keys (a card lifted with the arrows, the slider) are not for this one.
  e.stopPropagation();
  all[to].focus();
}

export const CardSquares = memo(function CardSquares({ tasks, label, onOpen, echo = NONE, fluid = false, className = '', children }: {
  tasks: readonly BoardTask[];
  /** What they are, for who does not see them: «Waiting, 15 cards». */
  label: string;
  onOpen?: OpenTask;
  /** The ids drawn somewhere else too (a card that waits for you is in its column AND in its version): they are not the form that travels. */
  echo?: ReadonlySet<string>;
  /** The side is the page's (`--sq`, «Projects»), not the small fixed one. */
  fluid?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const tr = useT();
  const sorted = useMemo(() => byTone(tasks), [tasks]);
  const Square = onOpen ? 'button' : 'span';
  return (
    <span
      data-zoom-squares="" role={onOpen ? 'group' : 'img'} aria-label={label}
      onKeyDown={onOpen && move}
      onClick={onOpen && ((e) => {
        const id = (e.target as HTMLElement).dataset.square;
        if (!id) return;
        e.stopPropagation();
        onOpen(id);
      })}
      style={{ gap: SQUARE_GAP } as CSSProperties}
      className={`flex flex-wrap ${fluid ? '' : '[--sq:--spacing(2.5)] coarse:[--sq:--spacing(3.5)]'} ${className}`}
    >
      {children}
      {sorted.map((t, i) => {
        const tone = cardTone(t);
        return (
          <Square
            key={t.id} {...(onOpen && { type: 'button', tabIndex: i === 0 ? 0 : -1, 'aria-label': tr(`board.square.${tone}`, { title: t.text }) })}
            data-square={t.id} data-zoom-square={echo.has(t.id) ? undefined : t.id} data-tone={tone} title={t.text}
            className={`${TONE_SQUARE[tone]} size-(--sq) hover:outline-2 hover:outline-offset-1 hover:outline-app-text-secondary`}
          />
        );
      })}
    </span>
  );
});
