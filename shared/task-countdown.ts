/**
 * What a card's estimate is read from, and the exact weight of its session.
 *
 * The estimate is learned from the cards this board already closed (the agent
 * time of the same project), never from a constant: with no history there is no
 * estimate. Time against that estimate is `work-measure.ts`.
 */

import { CONTEXT_CRITICAL_PERCENT, contextLevel, type ContextLevel } from "./context-thresholds";

/** Closed cards needed before the history says anything. */
export const MIN_ESTIMATE_SAMPLES = 5;

/** How many closed cards the history reads, the most recent first: the recent ones say more. */
export const HISTORY_CAP = 50;

/**
 * The share of closed cards that finished within the estimate at departure.
 * The median (0.5) was broken by one card in two by construction, and the tail
 * is long: on the 1.055 cards closed by 17/11 half ran past it and one in
 * twenty took more than 4.5 times as long. At 0.7 the estimate at departure
 * holds for 68% of them.
 */
export const DEPARTURE_SHARE = 0.7;

export interface EstimateSample { agentMs: number }

/** What an estimate is read from: the figure at departure and the durations it came from, sorted ascending. */
export interface EstimateBasis {
  departureMs: number;
  historyMs: readonly number[];
}

/** The value a share `p` of a sorted list stays under, interpolated between its neighbours. */
export function valueAt(sorted: readonly number[], p: number): number {
  const i = p * (sorted.length - 1);
  const lo = Math.floor(i);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo));
}

/** The estimate of the closed cards given (the most recent first), or `null` below the sample floor. */
export function estimateBasis(done: readonly EstimateSample[]): EstimateBasis | null {
  const xs = done.slice(0, HISTORY_CAP).map((d) => d.agentMs).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (xs.length < MIN_ESTIMATE_SAMPLES) return null;
  return { departureMs: valueAt(xs, DEPARTURE_SHARE), historyMs: xs };
}

export interface SessionWeightInput {
  /** Context tokens of the last provider call, as the provider reported them. */
  usedTokens: number | null;
  windowTokens: number | null;
  /** Provider flagged the figure as an estimate: the UI must say so. */
  estimated?: boolean;
  billableTokens: number;
  cacheReadTokens: number;
  costCents: number;
  /** Sum of the same figures over the child sessions. */
  subAgents?: { count: number; billableTokens: number; costCents: number };
  /** Share of the window at which compaction is called for (0..1); defaults to the shared critical threshold. */
  compactAt?: number;
}

export interface SessionWeight {
  usedTokens: number | null;
  percent: number | null;
  /** Tokens left before compaction; `null` without a measured context. */
  untilCompactionTokens: number | null;
  /** The shared level of the measure (`context-thresholds`); `null` without a measured context. */
  level: ContextLevel | null;
  billableTokens: number;
  cacheReadTokens: number;
  costCents: number;
  estimated: boolean;
  childCount: number;
  /** Own billable tokens plus the children's. */
  totalBillableTokens: number;
  totalCostCents: number;
}

export function sessionWeight(i: SessionWeightInput): SessionWeight {
  const kids = i.subAgents ?? { count: 0, billableTokens: 0, costCents: 0 };
  const measured = i.usedTokens != null && i.windowTokens != null && i.windowTokens > 0;
  const percent = measured ? Math.min(100, Math.round(((i.usedTokens as number) / (i.windowTokens as number)) * 1000) / 10) : null;
  const limit = measured ? Math.round((i.windowTokens as number) * (i.compactAt ?? CONTEXT_CRITICAL_PERCENT / 100)) : null;
  return {
    usedTokens: i.usedTokens,
    percent,
    untilCompactionTokens: limit != null ? Math.max(0, limit - (i.usedTokens as number)) : null,
    level: percent != null ? contextLevel(percent, i.usedTokens as number) : null,
    billableTokens: i.billableTokens,
    cacheReadTokens: i.cacheReadTokens,
    costCents: i.costCents,
    estimated: !!i.estimated,
    childCount: kids.count,
    totalBillableTokens: i.billableTokens + kids.billableTokens,
    totalCostCents: i.costCents + kids.costCents,
  };
}

/** What the provider measured of a session's context, in the shape `sessionWeight` takes. */
export interface ContextMeasure {
  usedTokens: number;
  windowTokens: number;
  estimated: boolean;
}

/**
 * The measure out of a live-context payload (`GET /api/context/live`, the
 * `stream:context` frame), or `null` when the provider reported none: a zero
 * or a missing window is "not measured", never a 0% to draw.
 */
export function contextMeasure(
  c: { usage?: { used?: number | null; size?: number | null } | null; estimated?: boolean } | null | undefined,
): ContextMeasure | null {
  const used = c?.usage?.used;
  const size = c?.usage?.size;
  if (typeof used !== "number" || typeof size !== "number") return null;
  if (!(used > 0) || !(size > 0)) return null;
  return { usedTokens: used, windowTokens: size, estimated: !!c?.estimated };
}

/** One child session as the weight of its mother counts it. */
export interface ChildWeightRow { billableTokens: number; costCents: number }

/** The children block of `sessionWeight`: how many and what they spent. Rows with nothing measured still count as children. */
export function foldChildren(rows: readonly ChildWeightRow[]): { count: number; billableTokens: number; costCents: number } {
  let billableTokens = 0;
  let costCents = 0;
  for (const r of rows) {
    billableTokens += Math.max(0, r.billableTokens);
    costCents += Math.max(0, r.costCents);
  }
  return { count: rows.length, billableTokens, costCents };
}

/**
 * A card's own share of its counter. `tasks.agent_tokens` already carries the
 * children (the dispatcher's ledger reads them with the parent), so the own
 * part is what is left after taking them out: summing the children again on
 * top of the counter would count them twice.
 */
export function ownOfCounter(counter: number, childrenShare: number): number {
  return Math.max(0, counter - childrenShare);
}
