/**
 * The week's quota in one figure, for the user menu (USERMENU-01): how much of
 * it is used, and whether what is left lasts until it renews. The answer is the
 * Usage page's own (`quotaAnswer`); without the proxy that reads the accounts it
 * comes from the plan's window, as in «Models and accounts».
 */
import type { PlanUsage } from '../../../shared/provider-hold';
import type { QuotaUsePace } from '../../../shared/quota-use';
import type { ClaudeAccount } from './accountQuotas';
import { quotaAnswer, tanksOf } from './quotaUse';
import { weekForecast } from './weekForecast';

export interface WeekUse {
  /** 0-100, over every account work can go to. */
  pct: number;
  /** It ends before it renews. */
  short: boolean;
}

export function accountsWeekUse(accounts: readonly ClaudeAccount[], pace: QuotaUsePace | null, now: number): WeekUse | null {
  const tanks = tanksOf(accounts);
  if (tanks.length === 0) return null;
  const used = tanks.reduce((sum, t) => sum + Math.min(100, 100 - t.left), 0) / tanks.length;
  // Nothing left anywhere is short whatever the pace says.
  return { pct: Math.round(used), short: tanks.every((t) => t.left <= 0) || quotaAnswer(accounts, pace, now).kind === 'ends' };
}

export function planWeekUse(plan: PlanUsage | null, now: number): WeekUse | null {
  const week = plan?.sevenDay;
  if (!week) return null;
  const forecast = weekForecast(week.utilization, week.resetsAtMs ?? null, now);
  return { pct: Math.round(week.utilization), short: forecast !== null && forecast.kind !== 'lasts' };
}
