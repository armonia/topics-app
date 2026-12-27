import type { MouseEvent } from 'react';
import { BellRing, TriangleAlert } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import ROW_STATE_EN from '../../lib/i18n-row-state-en';
import ROW_STATE_IT from '../../lib/i18n-row-state-it';
import type { RowState } from '../../lib/rowState';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { formatBadgeCount } from './NotificationBadge';

addCatalogue('it', ROW_STATE_IT);
addCatalogue('en', ROW_STATE_EN);

/**
 * THE SIGN OF A STATE, told apart by SHAPE before colour: a full amber disc with
 * the bell of a stopped agent, a red triangle, the one moving mark of work, a
 * plain blue dot. `still` draws nothing: a quiet row has only its time.
 *
 * `count`: how many questions, or how many a folded row speaks for. One is the sign alone.
 * `onPress`: the way to who asks, where the row itself leads elsewhere (a shut project).
 */
export function StateSign({ state, count = 1, label, testId = 'row-state', onPress }: { state: RowState; count?: number; label?: string; testId?: string; onPress?: () => void }) {
  const tr = useT();
  if (state === 'still') return null;
  const many = count > 1 ? formatBadgeCount(count) : null;
  const say = label ?? [tr(`rowState.${state}`), many].filter(Boolean).join(' · ');
  const Tag = onPress ? 'button' : 'span';
  return (
    <Tag {...(onPress ? { type: 'button' as const, onClick: (e: MouseEvent) => { e.stopPropagation(); onPress(); } } : { role: 'img' })} aria-label={say} title={say} data-testid={testId} data-state={state} data-loader-state={state === 'working' ? 'working' : undefined} data-count={count > 1 ? count : undefined} className={onPress ? 'state-sign tap-expand-y' : 'state-sign'}>
      {state === 'needs-you' && <BellRing size={11} strokeWidth={2.5} aria-hidden="true" />}
      {state === 'error' && <TriangleAlert size={14} aria-hidden="true" />}
      {state === 'working' && <SparkLoader size={12} activity="think" />}
      {many && state !== 'working' && <span>{many}</span>}
    </Tag>
  );
}
