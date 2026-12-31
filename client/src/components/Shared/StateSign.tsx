import type { MouseEvent } from 'react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import ROW_STATE_EN from '../../lib/i18n-row-state-en';
import ROW_STATE_IT from '../../lib/i18n-row-state-it';
import { signOf, type RowState } from '../../lib/rowState';
import { FactSign } from './FactSign';
import type { WaitingWords } from './useWaitingWords';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { formatBadgeCount } from './NotificationBadge';

addCatalogue('it', ROW_STATE_IT);
addCatalogue('en', ROW_STATE_EN);

/**
 * THE SIGN OF A STATE, after the name of a row: the one moving mark of work, or a
 * full round pill with how many (questions, messages, rows a folded one speaks
 * for). On a row of its colour the pill is the ink of that row turned inside
 * out; on a plain one it carries the colour itself. `still` draws nothing.
 *
 * `onPress`: the way to who asks, where the row itself leads elsewhere (a shut project).
 */
export function StateSign({ state, count = 1, label, testId = 'row-state', onPress, waits, figure = false, quiet = false, onFill = false, sign = false, shape = false, going = false, alone = false }: {
  state: RowState;
  count?: number;
  label?: string;
  testId?: string;
  onPress?: () => void;
  waits?: WaitingWords | null;
  /** The moving mark says how many rows work, beside itself, when they are more than one. */
  figure?: boolean;
  /** The mark of an open row, or beside a louder sign. */
  quiet?: boolean;
  /** The sign of the state goes in the pill, before the number: nothing at the head of the row says it. */
  sign?: boolean;
  /** The sign alone, with no number and no plate. */
  shape?: boolean;
  /** It asks and goes on (`signOf`). */
  going?: boolean;
  /** It speaks for one row: one thing asked is its sign with no figure, which leaves the name a letter more. */
  alone?: boolean;
  /** The row has a colour of its own: the mark reads its ink again when that comes and goes. */
  onFill?: boolean;
}) {
  const tr = useT();
  if (state === 'still') return null;
  const many = formatBadgeCount(Math.max(1, count));
  const say = label ?? [tr(`rowState.${state}`), waits?.text, count > 1 && many].filter(Boolean).join(' · ');
  const signed = (sign || shape) && signOf(state, going) !== null;
  const figured = !shape && !(signed && alone && count <= 1);
  const Tag = onPress ? 'button' : 'span';
  return (
    <Tag {...(onPress ? { type: 'button' as const, onClick: (e: MouseEvent) => { e.stopPropagation(); onPress(); } } : { role: 'img' })} aria-label={say} title={say} data-testid={testId} data-state={state} data-waiting-on={waits?.on} data-agents={waits?.agents || undefined} data-loader-state={state === 'working' ? 'working' : undefined} data-count={count > 1 ? count : undefined} data-quiet={quiet || undefined} data-shape={shape ? '' : undefined} data-sign={signed && figured ? '' : undefined} data-going={going || undefined} data-wide={!shape && (state === 'working' ? figure && count > 1 : true) && many.length > 1 ? '' : undefined} className={onPress ? 'state-sign tap-expand-y' : 'state-sign'}>
      {state === 'working' && <SparkLoader size={12} activity="think" onFill={onFill} />}
      {state === 'working' && figure && count > 1 && <span className="cap-box">{many}</span>}
      {signed && <FactSign state={state} going={going} size={shape ? 13 : 11} />}
      {state !== 'working' && figured && <span className="cap-box">{many}</span>}
    </Tag>
  );
}
