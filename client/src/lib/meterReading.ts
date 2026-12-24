/**
 * WHERE A PIECE OF WORK STANDS ON ITS LINE. The numbers come from `workMeasure`;
 * here they become positions along one axis and whole minutes, once, so the
 * column, the card and its panel cannot draw two different things.
 *
 * The line is a road, not a bar that fills up: the dot is now, the full mark
 * the estimate, and past the mark the road goes on. Getting there is not
 * being finished.
 */
import type { LiveAgentRow } from '../../../shared/live-work';
import { cardClock, workMeasure, type CardWorkFields, type WorkClock, type WorkHoldReason } from '../../../shared/work-measure';

export type MeterState = 'working' | 'still' | 'failed' | 'done';

export interface MeterWork {
  clock: WorkClock;
  state: MeterState;
  held?: { since: string; reason: WorkHoldReason } | null;
  /** Work done at each stop it was taken up from. */
  cuts?: readonly number[];
}

const MIN = 60_000;
/** The estimate sits here on the line, so there is always road after it. */
const MARK_AT = 0.78;
/** Work past its estimate never touches the end: it is still going. */
const NOW_AT_MOST = 0.95;

export interface MeterReading {
  state: MeterState;
  /** Whole minutes worked: a figure says 28 until the 29th is over. */
  workedMin: number;
  /** Null without an estimate: there is no line to draw. */
  line: {
    firstMin: number;
    /** What the work is measured against: the figure in force, or the first one once it is over. */
    againstMin: number;
    revised: boolean;
    /** Above zero past `againstMin`, below while there is time left. */
    pastMin: number;
    /** Positions, in percent of the line. */
    now: number;
    first: number;
    mark: number;
    /** Past the FIRST estimate: this stretch, and nothing else, is amber. */
    late: boolean;
    /** Where the work stopped and went on, in percent of the line. */
    cuts: number[];
  } | null;
}

const minutes = (ms: number) => Math.max(1, Math.round(ms / MIN));
const percent = (part: number, whole: number) => Math.round(Math.min(1, part / whole) * 1000) / 10;

/** Cuts closer than this read as a smudge: the first of a crowd stands for it. */
const CUTS_APART = 3;
const apart = (at: number[]) => at.reduce<number[]>((kept, x) => (x - (kept.at(-1) ?? 0) >= CUTS_APART ? [...kept, x] : kept), []);

export function meterReading(work: MeterWork, now: number): MeterReading {
  const { workedMs, estimate } = workMeasure(work.clock, now);
  const workedMin = Math.floor(workedMs / MIN);
  if (!estimate) return { state: work.state, workedMin, line: null };
  const over = work.state === 'done';
  const againstMs = over ? estimate.firstMs : estimate.currentMs;
  const axis = Math.max(againstMs / MARK_AT, workedMs / NOW_AT_MOST);
  const againstMin = minutes(againstMs);
  return {
    state: work.state,
    workedMin,
    line: {
      firstMin: minutes(estimate.firstMs),
      againstMin,
      revised: estimate.revised && !over,
      pastMin: workedMin - againstMin,
      now: percent(workedMs, axis),
      first: percent(estimate.firstMs, axis),
      mark: percent(againstMs, axis),
      late: workedMs > estimate.firstMs,
      cuts: apart((work.cuts ?? []).filter((ms) => ms < workedMs).map((ms) => percent(ms, axis))),
    },
  };
}

/**
 * How far apart two looks at the clock must be to change the drawing: whole
 * divisors of a minute, so no figure is ever late, and about half a pixel of a
 * column's line. Between two of them a row has nothing to redraw.
 */
export function meterStepMs(clock: WorkClock): number {
  const longest = Math.max(clock.plan?.revisedMs ?? 0, clock.plan?.firstMs ?? 0);
  return !longest ? MIN : [MIN, 30_000, 20_000].find((step) => step <= longest * 0.005) ?? 10_000;
}

/** A sub-agent as the meter reads it. Its time counts from its birth, waits included, like the history its estimate comes from. */
export function childWork(child: Pick<LiveAgentRow, 'state' | 'startedAt' | 'estimate'>): MeterWork {
  return { clock: { bookedMs: 0, since: child.startedAt, plan: child.estimate ?? null }, state: child.state === 'working' ? 'working' : 'still' };
}

type MeterCard = CardWorkFields & { status: string; dispatchState?: string | null };

/**
 * Does a card show its time? At work even without an estimate; delivered,
 * closed or failed only against one. A failed card is back in Todo or in
 * Backlog, so its column does not say it: the dispatch state does.
 */
export function cardIsMetered(card: MeterCard): boolean {
  const worked = (card.agentMs ?? 0) > 0;
  if (card.status === 'in_progress') return worked || !!card.workSince || !!card.workHeld || !!card.estimate;
  return worked && !!card.estimate && (card.status === 'review' || card.status === 'done' || card.dispatchState === 'failed');
}

/** A card as the meter reads it. */
export function cardWork(card: MeterCard): MeterWork {
  const state: MeterState = card.status === 'done' ? 'done'
    : card.dispatchState === 'failed' ? 'failed'
      // Handed over and not moved yet: its chip says «delivered», and «stopped» next to it was a second story.
      : card.status === 'review' || (card.dispatchState === 'delivered' && !card.workSince) ? 'done'
        : card.workSince && !card.workHeld ? 'working' : 'still';
  return { clock: cardClock(card), state, held: card.workHeld ?? null, cuts: card.workCuts };
}
