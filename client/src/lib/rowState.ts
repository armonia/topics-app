import { Hourglass, MessageCircleQuestion, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { AttentionTier } from '../types';
import { STATUS_CHIP, STATUS_FIGURE, STATUS_ICON, STATUS_INK } from './statusVisual';

/**
 * ONE FACT, ONE SIGNAL (LAYOUT-51): the table every surface reads, the rows, the
 * tabs, the tiles, the cards, the bell and the foot of the chat. Most urgent first:
 *
 *   needs-you  it asks the person, stopped on them or going on meanwhile. Only
 *              the answer takes it away, never a look
 *   error      its last turn ended badly and nobody has looked
 *   working    a turn is open, or a command of its own runs
 *   unread     it finished and nobody has looked
 *   waiting    it goes on by itself, once something that is not the person ends:
 *              a pull request, a card, an hour, a place, another agent
 *   still      read, nothing running: only the time is said
 *
 * Amber and the signs of a question are written here and nowhere else on those
 * surfaces (`tests/unit/one-fact-one-signal.test.ts`).
 */
export type RowState = 'needs-you' | 'error' | 'working' | 'unread' | 'waiting' | 'still';

export interface FactSignal {
  /** The colour the whole row, tab or tile takes; none is neutral. */
  fill: AttentionTier | null;
  /** The sign at its head. */
  sign: LucideIcon | null;
  /** The sign in place of the first when the agent goes on while it asks. */
  going?: LucideIcon;
  /** The sign and its words on a neutral ground. */
  ink: string;
  /** The same fact as a chip, on a card. */
  chip: string;
  /** A small figure on a count pill. */
  figure?: string;
  /** The edge of a box that holds it. */
  edge?: string;
  /** The ring of a chip that waits for a hand, not for an answer. */
  ring?: string;
}

/** A chip of a card that says a fact which is not the person's turn. */
export const NEUTRAL_CHIP = 'bg-black/5 dark:bg-white/10 text-app-text-secondary';
const NEUTRAL = { fill: null, sign: null, ink: 'text-app-text-secondary', chip: NEUTRAL_CHIP } as const;

export const FACT_SIGNALS: Record<RowState, FactSignal> = {
  'needs-you': { fill: 'needs-you', sign: STATUS_ICON.wait, going: MessageCircleQuestion, ink: STATUS_INK.wait, chip: STATUS_CHIP.wait, figure: STATUS_FIGURE.wait, edge: 'border-amber-500/25', ring: 'ring-amber-400/30' },
  error: { fill: 'error', sign: TriangleAlert, ink: STATUS_INK.danger, chip: STATUS_CHIP.danger },
  working: { ...NEUTRAL, figure: STATUS_FIGURE.working },
  unread: { ...NEUTRAL, fill: 'done' },
  waiting: { ...NEUTRAL, sign: Hourglass },
  still: NEUTRAL,
};

const URGENCY = Object.keys(FACT_SIGNALS) as RowState[];

/** The sign at the head of a fact. `going`: the agent asks and works on. */
export const signOf = (state: RowState, going = false): LucideIcon | null => (going && FACT_SIGNALS[state].going) || FACT_SIGNALS[state].sign;

export interface RowSignals {
  /** The lit tier of the attention state, or null. */
  tier: AttentionTier | null;
  /** A turn open, or work left running, at any depth. */
  working?: boolean;
  /** A question for the person, whether its agent stopped on it or goes on. */
  asks?: boolean;
  /** Messages nobody has read. */
  news?: number;
  /** It waits for something that is not the person. */
  waiting?: boolean;
}

export function rowState({ tier, working = false, asks = false, news = 0, waiting = false }: RowSignals): RowState {
  // Whoever asks lights its row at work too: the mark of work stays beside the name.
  if (tier === 'needs-you' || asks) return 'needs-you';
  if (tier === 'error') return 'error';
  if (working) return 'working';
  if (tier === 'done' || news > 0) return 'unread';
  return waiting ? 'waiting' : 'still';
}

/** The two states whose words take the place of the last message. */
export const wantsPerson = (state: RowState): boolean => state === 'needs-you' || state === 'error';

/** The states a row wears in full: what it asks, what is new, what broke. */
export const fillsRow = (state: RowState): boolean => FACT_SIGNALS[state].fill !== null;

/** The states with a second line: those, and what a quiet row waits for. */
export const saysMore = (state: RowState): boolean => fillsRow(state) || state === 'waiting';

/** What a folded row says for the ones it hides. */
export function mostUrgent(states: Iterable<RowState>): RowState {
  let best = URGENCY.length - 1;
  for (const s of states) best = Math.min(best, URGENCY.indexOf(s));
  return URGENCY[best]!;
}
