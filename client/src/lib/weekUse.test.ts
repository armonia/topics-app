/**
 * @covers USERMENU-01
 *
 * The figure of the menu's «Usage» row and the Usage page answer the same
 * question with the same rule: amber only when the week does not last.
 */
import { describe, expect, test } from 'bun:test';
import type { ClaudeAccount } from './accountQuotas';
import { accountsWeekUse, planWeekUse } from './weekUse';

const NOW = Date.UTC(2026, 11, 31, 12);
const DAY = 86_400_000;
const account = (label: string, pct: number | null, over: Partial<ClaudeAccount> = {}) =>
  ({ label, name: label, active: false, state: 'ok', priority: 0, week: pct === null ? null : { pct, resetsAtMs: NOW + 2 * DAY }, ...over }) as ClaudeAccount;
const pace = (pointsPerHour: number) => ({ reliable: true, lastReadMs: NOW, pointsPerHour, hoursRead: 48 }) as Parameters<typeof accountsWeekUse>[1];

describe('the week in one figure', () => {
  test('one account says its own percent, grey while it lasts and amber when it does not', () => {
    expect(accountsWeekUse([account('a', 81, { active: true })], pace(0.1), NOW)).toEqual({ pct: 81, short: false });
    expect(accountsWeekUse([account('a', 81, { active: true })], pace(2), NOW)).toEqual({ pct: 81, short: true });
  });

  test('several accounts are one quota: a full one does not alarm while another has room', () => {
    expect(accountsWeekUse([account('a', 100, { active: true }), account('b', 20)], pace(0.5), NOW)).toEqual({ pct: 60, short: false });
    expect(accountsWeekUse([account('a', 100, { active: true }), account('b', 100)], null, NOW)).toEqual({ pct: 100, short: true });
  });

  test('no reading is no figure, and an account switched off does not count', () => {
    expect(accountsWeekUse([account('a', null, { active: true })], pace(1), NOW)).toBeNull();
    expect(accountsWeekUse([account('a', 40, { active: true }), account('b', 100, { state: 'off' })], null, NOW)).toEqual({ pct: 40, short: false });
  });

  test('without the proxy the plan answers, by its own forecast', () => {
    const plan = (utilization: number) => ({ fiveHour: null, sevenDay: { utilization, resetsAtMs: NOW + 2 * DAY }, observedAtMs: NOW }) as Parameters<typeof planWeekUse>[0];
    expect(planWeekUse(null, NOW)).toBeNull();
    expect(planWeekUse(plan(40), NOW)).toEqual({ pct: 40, short: false });
    expect(planWeekUse(plan(90), NOW)).toEqual({ pct: 90, short: true });
  });
});
