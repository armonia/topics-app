import { STATUS_DOT } from '../../lib/statusVisual';
import type { CardTone } from './overviewModel';

const BASE = 'block shrink-0 rounded-[min(var(--radius-xs),25%)]';

/** The look of a card's square, by how the card stands. */
export const TONE_SQUARE: Record<CardTone, string> = {
  wait: `${BASE} ${STATUS_DOT.wait}`,
  working: `${BASE} ${STATUS_DOT.working}`,
  idle: `${BASE} bg-app-text-muted/60`,
  done: `${BASE} border border-app-text-muted/60`,
};
