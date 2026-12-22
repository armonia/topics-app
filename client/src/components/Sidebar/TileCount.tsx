import type { ReactNode } from 'react';
import { NAV_TILE_COUNT } from '@/lib/selectionStyles';
import { STATUS_CHIP, type StatusTone } from '@/lib/statusVisual';

/**
 * A nav tile's figure that is not a notification (work running, the hub down,
 * the brake): the same pill as `NotificationBadge`, tinted by its state, so
 * every figure of the nav row has one height and one shape (card 76c69af7).
 */
export function TileCount({ tone, title, testId, state, className, children }: {
  tone: StatusTone;
  title: string;
  testId: string;
  /** `data-loader-state` of a work count, the same word the board tab carries. */
  state?: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <span data-testid={testId} data-loader-state={state} title={title} aria-label={title} className={`${NAV_TILE_COUNT} ${STATUS_CHIP[tone]} ${className}`}>
      {children}
    </span>
  );
}
