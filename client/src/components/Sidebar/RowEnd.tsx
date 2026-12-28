import type { CSSProperties, ReactNode } from 'react';
import { ROW_TRAIL } from '../../lib/selectionStyles';
import { fillsRow, type RowState } from '../../lib/rowState';
import { RelativeTime } from '../Shared/RelativeTime';
import { StateSign } from '../Shared/StateSign';
import { formatBadgeCount } from '../Shared/NotificationBadge';

/** The sign's width in pixels: a dot, a round pill, or as wide as its figures. */
const signWidth = (state: RowState, count = 1) => (state === 'still' ? 0 : state === 'working' ? 23 : Math.max(23, 12 + 7.6 * formatBadgeCount(Math.max(1, count)).length));

/**
 * THE END OF A ROW, the same on every one: the sign of its one state, then the
 * time of that state, flush right and centred on the row. The time has a width
 * of its own, so the signs of a column stand under one another.
 *
 * It also DECLARES THE ROW'S COLOUR: `data-fill` on this element paints the row
 * that holds it (index.css), so every kind of row takes it by drawing its end.
 *
 * THE NAME WINS over the time: where both do not fit, the time leaves whole (index.css).
 *
 * The time follows the sign: at work since, waiting for you since, finished
 * since; alone it is the last time something happened.
 */
export function RowEnd({ state, since, last, count, label, time, word, onPress, plain }: {
  state: RowState;
  /** When the state began, in ms. */
  since?: number | null;
  /** The last activity: what a quiet row says. */
  last?: number | string | null;
  /** How many rows a folded one speaks for. */
  count?: number;
  label?: string;
  /** In place of the time: a clock with its own rule (the minutes worked on a card). */
  time?: ReactNode;
  /** What a press on the sign does. */
  onPress?: () => void;
  /** A failure's own word in place of the time, where the row has no second line to say it. */
  word?: string;
  /** The sign speaks for rows drawn below (an open project): it keeps its colour, the row stays plain. */
  plain?: boolean;
}) {
  return (
    <div className={`${ROW_TRAIL} row-end tabular-nums`} data-testid="row-end" data-row-state={state} data-fill={!plain && fillsRow(state) ? state : undefined} style={{ '--sign': `${signWidth(state, count)}px` } as CSSProperties}>
      <StateSign state={state} count={count} label={label} onPress={onPress} />
      {word && state === 'error' ? <span className="row-end-word">{word}</span>
        : <span className="row-end-time">{time ?? <RelativeTime at={(state !== 'still' && since) || last} />}</span>}
    </div>
  );
}
