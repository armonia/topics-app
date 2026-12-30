import { STATUS_DOT } from '../../lib/statusVisual';
import type { CardTone } from './overviewModel';

const BASE = 'block shrink-0 rounded-[min(var(--radius-xs),25%)]';

/** The look of a card's square, by how the card stands. */
export const TONE_SQUARE: Record<CardTone, string> = {
  // In the light theme the amber of the sidebar's badge (`NotificationBadge`): the darker one of a dot reads as rust
  // on a whole field of squares. That amber is 2.1:1 on white, so a thin line of the darker one draws its edge.
  wait: `${BASE} border border-amber-700 bg-amber-500 dark:border-transparent dark:bg-amber-400`,
  working: `${BASE} ${STATUS_DOT.working}`,
  idle: `${BASE} bg-app-text-muted/60`,
  done: `${BASE} border border-app-text-muted/60`,
};
