/**
 * What the Usage page promises: the forecast, the total in words, the pace
 * against the usual one. A reading that is missing never becomes a promise.
 * @covers USAGE-40
 */
import { describe, expect, test } from 'bun:test';
import type { ClaudeAccount } from './accountQuotas';
import { foldedLeft, foldRows, forecastQuota, percentsOf, quotaAnswer, readQuotaUse, speedOf, weeksOf, withWeek, type QuotaUseDay, type QuotaUseRow } from './quotaUse';

const H = 3_600_000;
const NOW = Date.parse('2026-12-24T12:40:00Z');
const account = (label: string, pct: number | null, resetIn: number | null, o: Partial<ClaudeAccount> = {}): ClaudeAccount => ({
  name: label, label, plan: 'Max 20x', active: false, disabled: false, priority: 0, state: 'ready', fiveH: null,
  week: pct === null ? null : { pct, resetsAtMs: resetIn === null ? null : NOW + resetIn * H },
  cap: { ownFiveH: null, ownWeek: null, fiveH: null, week: null, over: false }, block: null, lastResort: false, retryAfterMs: null, modelBlocks: [], minutesToLimit: null, dormant: false, ...o,
});
const inUse = { active: true, state: 'in-use' as const };
const pace = { pointsPerHour: 1, hoursRead: 24, lastReadMs: NOW, reliable: true };

describe('does it last until it renews?', () => {
  test('the account in use ends today, the next one carries the rest', () => {
    const a = quotaAnswer([account('b', 31, 120), account('a', 92, 44, inUse)], pace, NOW);
    expect(a).toMatchObject({ kind: 'lasts', first: { label: 'a', endsAtMs: NOW + 8 * H, next: 'b' } });
  });
  test('several end one after the other: the one that reaches its renewal is named', () => {
    // As it was on 30/12: three end within hours, the fourth reaches its renewal.
    const four = [account('a', 98, 120, { ...inUse }), account('b', 95, 100, { priority: 3 }), account('c', 94, 90, { priority: 2 }), account('d', 41, 40, { priority: 1 }), account('e', 100, 60)];
    const a = quotaAnswer(four, pace, NOW);
    expect(a).toMatchObject({ kind: 'lasts', first: { label: 'a', endsAtMs: NOW + 2 * H, next: 'b', holds: 'd' } });
    expect(a.kind === 'lasts' && [...a.forecast.endsAt.keys()].sort()).toEqual(['a', 'b', 'c', 'e']);
    // The next one is the one that holds: one name.
    expect(quotaAnswer([account('b', 31, 120), account('a', 92, 44, inUse)], pace, NOW)).toMatchObject({ first: { next: 'b', holds: 'b' } });
  });
  test('it lasts when the renewal comes first', () => {
    expect(quotaAnswer([account('a', 42, 44, inUse)], pace, NOW)).toMatchObject({ kind: 'lasts', first: { endsAtMs: null } });
  });
  test('every account empty before the first renewal: when, and when it comes back', () => {
    const a = quotaAnswer([account('a', 97, 44, inUse), account('b', 94, 120)], pace, NOW);
    expect(a).toMatchObject({ kind: 'ends', dryAtMs: NOW + 9 * H, backAtMs: NOW + 44 * H });
  });
  test('dry again after the first renewal is still said', () => {
    // a renews in 2 h with 100 points; at 2 points per hour they are gone in 52 h, b renews in 160.
    const a = quotaAnswer([account('a', 97, 2, inUse), account('b', 100, 160)], { ...pace, pointsPerHour: 1.5 }, NOW);
    expect(a.kind).toBe('ends');
  });
  test('accounts switched off or expired are not counted on', () => {
    const a = quotaAnswer([account('a', 97, 44, inUse), account('b', 0, 120, { state: 'off', disabled: true }), account('c', 0, 120, { state: 'expired' })], pace, NOW);
    expect(a.kind).toBe('ends');
  });
  test('few readings, old readings, or an unread week: no promise', () => {
    const ok = [account('a', 10, 44, inUse)];
    expect(quotaAnswer(ok, { ...pace, reliable: false }, NOW)).toEqual({ kind: 'unknown', why: 'pace' });
    expect(quotaAnswer(ok, { ...pace, lastReadMs: NOW - 3 * H }, NOW)).toEqual({ kind: 'unknown', why: 'pace' });
    expect(quotaAnswer(ok, null, NOW)).toEqual({ kind: 'unknown', why: 'pace' });
    expect(quotaAnswer([account('a', null, null, inUse), account('b', 10, 44)], pace, NOW)).toEqual({ kind: 'unknown', why: 'week' });
    expect(quotaAnswer([account('a', 10, null, inUse)], pace, NOW)).toEqual({ kind: 'unknown', why: 'week' });
    expect(quotaAnswer([], pace, NOW)).toEqual({ kind: 'unknown', why: 'week' });
  });
  test('nothing used in the last day: it lasts', () => {
    expect(forecastQuota([{ label: 'a', left: 5, resetsAtMs: NOW + H }], 0, NOW)).toMatchObject({ dryAtMs: null });
  });
});

describe('the week of an account', () => {
  const reading = (label: string, pct: number, hoursAgo = 0, resetsAtMs?: number) => ({ provider: 'claude', account: label, week: { pct, t: (NOW - hoursAgo * H) / 1000, resetsAtMs }, fiveH: null });
  test('the history wins over the proxy for the same window', () => {
    expect(withWeek([account('a', 84, 24)], [reading('A', 86.2)], NOW)[0]!.week).toEqual({ pct: 86, resetsAtMs: NOW + 24 * H });
    // A day old, it says nothing about today.
    expect(withWeek([account('a', 84, 24)], [reading('a', 12, 30)], NOW)[0]!.week!.pct).toBe(84);
  });
  test('what the proxy does not say comes from the history, unless its week is over', () => {
    expect(withWeek([account('a', null, null)], [reading('a', 40, 1, NOW + H)], NOW)[0]!.week).toEqual({ pct: 40, resetsAtMs: NOW + H });
    expect(withWeek([account('a', null, null)], [reading('a', 40, 1, NOW - H)], NOW)[0]!.week).toBeNull();
    expect(withWeek([account('a', null, null)], null, NOW)[0]!.week).toBeNull();
  });
  test('an account at rest has its whole week, and no renewal to promise', () => {
    expect(withWeek([account('a', null, null, { dormant: true })], [], NOW)[0]!.week).toEqual({ pct: 0, resetsAtMs: null });
  });
});

test('the folded accounts: the least left, never «at least 0%»', () => {
  expect(foldedLeft([64, 20, null])).toEqual({ least: 36 });
  expect(foldedLeft([100, 100, 41, 88, null])).toEqual({ some: 2 });
  expect(foldedLeft([100, 100])).toBeNull();
  expect(foldedLeft([null])).toBeNull();
});

test('the total in half weeks', () => {
  expect(weeksOf(146)).toEqual({ whole: 1, half: true });
  expect(weeksOf(10)).toEqual({ whole: 0, half: false });
  expect(weeksOf(48)).toEqual({ whole: 0, half: true });
  expect(weeksOf(455)).toEqual({ whole: 4, half: true });
});

const row = (kind: QuotaUseRow['kind'], points: number): QuotaUseRow => ({ kind, key: `${kind}${points}`, name: '', points, parts: [], lastAtMs: null, calls: 0, chats: [] });
test('what has no name is never folded away, and one row alone is not folded', () => {
  const rows = [9, 8, 7, 6, 5, 4, 3].map((p) => row('item', p));
  expect(foldRows([...rows, row('none', 1), row('unseen', 1)])).toMatchObject({ head: { length: 5 }, folded: { length: 2 }, tail: { length: 2 } });
  expect(foldRows(rows.slice(0, 6)).folded).toEqual([]);
  expect(percentsOf([row('item', 57.6), row('item', 57.6), row('none', 30.8)], 146).reduce((s, v) => s + v, 0)).toBe(146);
});

describe('faster than usual', () => {
  const week = (used: number, usual: number | null, weeks = 4): QuotaUseDay[] => Array.from({ length: 7 }, (_, i) => ({ dayMs: i, used, usual, weeks }));
  test('said only past a tenth, and only with two weeks behind', () => {
    expect(speedOf(week(12.4, 10))).toEqual({ kind: 'faster', pct: 24 });
    expect(speedOf(week(10.5, 10))).toEqual({ kind: 'same' });
    expect(speedOf(week(7, 10))).toEqual({ kind: 'slower', pct: 30 });
    expect(speedOf(week(25, 10))).toEqual({ kind: 'double' });
    expect(speedOf(week(25, 10, 1))).toEqual({ kind: 'unknown', weeks: 1 });
    expect(speedOf(week(25, null, 0))).toEqual({ kind: 'unknown', weeks: 0 });
  });
});

test('an answer of another shape is not a reading', () => {
  expect(readQuotaUse(null)).toBeNull();
  expect(readQuotaUse({ error: 'x' })).toBeNull();
});
