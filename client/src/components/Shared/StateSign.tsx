import type { MouseEvent } from 'react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import ROW_STATE_EN from '../../lib/i18n-row-state-en';
import ROW_STATE_IT from '../../lib/i18n-row-state-it';
import type { RowState } from '../../lib/rowState';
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
export function StateSign({ state, count = 1, label, testId = 'row-state', onPress, waits, figure = false, quiet = false, onFill = false }: {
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
  /** The row has a colour of its own: the mark reads its ink again when that comes and goes. */
  onFill?: boolean;
}) {
  const tr = useT();
  if (state === 'still') return null;
  const many = formatBadgeCount(Math.max(1, count));
  const say = label ?? [tr(`rowState.${state}`), waits?.text, count > 1 && many].filter(Boolean).join(' · ');
  const Tag = onPress ? 'button' : 'span';
  return (
    <Tag {...(onPress ? { type: 'button' as const, onClick: (e: MouseEvent) => { e.stopPropagation(); onPress(); } } : { role: 'img' })} aria-label={say} title={say} data-testid={testId} data-state={state} data-waiting-on={waits?.on} data-agents={waits?.agents || undefined} data-loader-state={state === 'working' ? 'working' : undefined} data-count={count > 1 ? count : undefined} data-quiet={quiet || undefined} data-wide={(state === 'working' ? figure && count > 1 : true) && many.length > 1 ? '' : undefined} className={onPress ? 'state-sign tap-expand-y' : 'state-sign'}>
      {state === 'working' && <SparkLoader size={12} activity="think" onFill={onFill} />}
      {state === 'working' && figure && count > 1 && <span className="cap-box">{many}</span>}
      {state !== 'working' && <span className="cap-box">{many}</span>}
    </Tag>
  );
}
