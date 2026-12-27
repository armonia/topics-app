import { BellRing, TriangleAlert } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { RowState } from '../../lib/rowState';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { formatBadgeCount } from './NotificationBadge';

/**
 * THE SIGN OF A STATE, told apart by SHAPE before colour: a full amber disc with
 * the bell of a stopped agent, a red triangle, the one moving mark of work, a
 * plain blue dot. `still` draws nothing: a quiet row has only its time.
 *
 * `count`: how many a folded row speaks for. One is the sign alone.
 */
export function StateSign({ state, count = 1, label, testId = 'row-state' }: { state: RowState; count?: number; label?: string; testId?: string }) {
  const tr = useT();
  if (state === 'still') return null;
  const many = count > 1 ? formatBadgeCount(count) : null;
  const say = label ?? [tr(`rowState.${state}`), many].filter(Boolean).join(' · ');
  return (
    <span role="img" aria-label={say} title={say} data-testid={testId} data-state={state} data-count={count > 1 ? count : undefined} className="state-sign">
      {state === 'needs-you' && <BellRing size={11} strokeWidth={2.5} aria-hidden="true" />}
      {state === 'error' && <TriangleAlert size={14} aria-hidden="true" />}
      {state === 'working' && <SparkLoader size={12} activity="think" />}
      {many && state !== 'working' && <span>{many}</span>}
    </span>
  );
}
