import type { ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import { ROW_TRAIL } from '../../lib/selectionStyles';
import type { RowState } from '../../lib/rowState';
import { RelativeTime } from '../Shared/RelativeTime';
import { StateSign } from '../Shared/StateSign';

/**
 * THE END OF A ROW, the same on every one: the sign of its one state, then the
 * time of that state, flush right and centred on the row. The time has a width
 * of its own, so the signs of a column stand under one another.
 *
 * What the time says follows the sign: at work since, waiting for you since,
 * finished since. Alone it is the last time something happened, and says «fa»
 * so it never reads as a duration. A failure says its word instead of a time.
 */
export function RowEnd({ state, since, last, count, label, time, word, onPress }: {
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
  /** What a failure is called, when «error» is not it. */
  word?: string;
}) {
  const tr = useT();
  return (<>
    {state === 'needs-you' && <span aria-hidden="true" className="ask-ground" data-testid="ask-ground" />}
    <div className={`${ROW_TRAIL} row-end text-mini tabular-nums`} data-testid="row-end" data-row-state={state}>
      <StateSign state={state} count={count} label={label} onPress={onPress} />
      {state === 'error' ? <span className="row-end-word">{word ?? tr('rowState.errorWord')}</span>
        : time ?? (state === 'still'
          ? <RelativeTime at={last} suffix={tr('activity.updatedAgo', { label: '{label}' })} className="row-end-time" />
          : <RelativeTime at={since || last} className="row-end-time" />)}
    </div>
  </>);
}
