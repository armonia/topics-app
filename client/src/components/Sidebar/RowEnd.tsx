import { TriangleAlert } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';
import { ROW_TRAIL } from '../../lib/selectionStyles';
import { fillsRow, type RowState } from '../../lib/rowState';
import { RelativeTime } from '../Shared/RelativeTime';
import { StateSign } from '../Shared/StateSign';
import type { WaitingWords } from '../Shared/useWaitingWords';
import { formatBadgeCount } from '../Shared/NotificationBadge';

/** The sign's width in pixels: a dot, a round pill, or as wide as its figures. */
const signWidth = (state: RowState, count = 1) => (state === 'still' ? 0 : state === 'working' ? 23 : Math.max(23, 12 + 7.6 * formatBadgeCount(Math.max(1, count)).length));

/**
 * THE END OF A ROW, the same on every one: the sign of its one state, then the
 * time of that state, one step apart, flush right and centred on the row.
 *
 * It also DECLARES THE ROW'S COLOUR: `data-fill` on this element paints the row
 * that holds it (index.css), so every kind of row takes it by drawing its end.
 *
 * THE NAME WINS over the time: where both do not fit, the time leaves whole (index.css).
 *
 * The time follows the sign: at work since, waiting for you since, finished
 * since; alone it is the last time something happened.
 */
export function RowEnd({ state, since, last, count, label, time, word, onPress, plain, waits, signTestId }: {
  state: RowState;
  /** When the state began, in ms. */
  since?: number | null;
  /** The last activity: what a quiet row says. */
  last?: number | string | null;
  /** How many rows a folded one speaks for. */
  count?: number;
  label?: string;
  /** What a chat with its turn closed waits for (`useWaitingWords`): said by the moving mark, the row being one line of words. */
  waits?: WaitingWords | null;
  /** In place of the time: a clock with its own rule (the minutes worked on a card). */
  time?: ReactNode;
  /** What a press on the sign does. */
  onPress?: () => void;
  /** A failure's own word in place of the time, where the row has no second line to say it. */
  word?: string;
  /** The sign speaks for rows drawn below (an open project): it keeps its colour, the row stays plain. */
  plain?: boolean;
  /** The sign's test id, where a row is asked for by what it counts. */
  signTestId?: string;
}) {
  const failure = state === 'error' && !!word;
  return (
    <div className={`${ROW_TRAIL} row-end tabular-nums`} data-testid="row-end" data-row-state={state} data-fill={!plain && fillsRow(state) ? state : undefined} style={{ '--sign': `${signWidth(state, count)}px` } as CSSProperties}>
      {/* A failure with a word of its own counts nothing: its shape, then the word. */}
      {failure ? <span className="row-end-word" title={label} data-testid="row-state" data-state="error"><TriangleAlert size={12} aria-hidden="true" />{word}</span> : (<>
        <StateSign state={state} count={count} label={label} onPress={onPress} waits={state === 'working' ? waits : null} testId={signTestId} />
        <span className="row-end-time">{time ?? <RelativeTime at={(state !== 'still' && since) || last} />}</span>
      </>)}
    </div>
  );
}
