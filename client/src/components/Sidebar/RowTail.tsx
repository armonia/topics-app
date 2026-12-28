import type { CSSProperties, MouseEventHandler, ReactNode } from 'react';
import { ROW_TRAIL } from '../../lib/selectionStyles';

/**
 * THE END OF A SIDEBAR ROW: the count, then the time, flush with the right edge
 * on every row; with no time the count is at the edge. One order for a project,
 * a chat, a terminal and a page. The quieter marks (pin, elsewhere, server)
 * come before it, in a trail of their own.
 *
 * On the phone it is one fixed width (`.row-tail`, index.css), so the commands
 * before it stand in one column whatever the row has to say.
 *
 * `yields`: on a project's row the time gives its place to the name, whole.
 */
export function RowTail({ count, children, className = '', yields = false, counted = 0, style, onClick }: {
  count?: ReactNode;
  children?: ReactNode;
  className?: string;
  yields?: boolean;
  /** The figure `count` shows: how much of the tail never gives way. */
  counted?: number;
  style?: CSSProperties;
  onClick?: MouseEventHandler<HTMLElement>;
}) {
  const least = counted <= 0 ? 0 : counted < 10 ? 16 : counted < 100 ? 23 : 30;
  return (
    <div
      className={`${ROW_TRAIL} row-tail text-mini ${className}`}
      data-yields={yields ? 'last' : undefined}
      data-counted={yields && counted > 0 ? '' : undefined}
      style={yields ? { ...style, '--tail-count': `${least}px` } as CSSProperties : style}
      onClick={onClick}
    >
      {count}
      {children}
    </div>
  );
}
