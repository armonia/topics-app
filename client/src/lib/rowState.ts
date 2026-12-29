import type { AttentionTier } from '../types';

/**
 * THE ONE STATE OF A ROW, the same five everywhere (column, tabs, cards, bell):
 *
 *   needs-you  it is stopped until the person answers, or it is quiet with a
 *              question still open. Only the answer takes it away, never a look
 *   error      its last turn ended badly and nobody has looked
 *   working    a turn is open, or its agents or its commands run
 *   unread     it finished and nobody has looked
 *   still      read, nothing running: only the time is said
 *
 * Amber belongs to `needs-you` alone: a clock past its estimate or a card in a
 * queue in the same ink made every amber mean «maybe look here».
 */
export type RowState = 'needs-you' | 'error' | 'working' | 'unread' | 'still';

const URGENCY: readonly RowState[] = ['needs-you', 'error', 'working', 'unread', 'still'];

export interface RowSignals {
  /** The lit tier of the attention state, or null. */
  tier: AttentionTier | null;
  /** A turn open, or work left running, at any depth. */
  working?: boolean;
  /** Questions pinned for the person while the agent goes on. */
  asks?: boolean;
  /** Messages nobody has read. */
  news?: number;
}

export function rowState({ tier, working = false, asks = false, news = 0 }: RowSignals): RowState {
  if (tier === 'needs-you') return 'needs-you';
  if (tier === 'error') return 'error';
  // The question is counted on the row while the work goes on: it stops nobody yet.
  if (working) return 'working';
  if (asks) return 'needs-you';
  return tier === 'done' || news > 0 ? 'unread' : 'still';
}

/** The two states whose words take the place of the last message. */
export const wantsPerson = (state: RowState): boolean => state === 'needs-you' || state === 'error';

/** The states a row wears in full, and the only ones with a second line: what it asks, what is new, what broke. */
export const fillsRow = (state: RowState): boolean => wantsPerson(state) || state === 'unread';

/** What a folded row says for the ones it hides. */
export function mostUrgent(states: Iterable<RowState>): RowState {
  let best = URGENCY.length - 1;
  for (const s of states) best = Math.min(best, URGENCY.indexOf(s));
  return URGENCY[best]!;
}
