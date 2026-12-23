/** @covers SETPAGE-06 */
import { describe, expect, test } from 'bun:test';
import { WEEK_MS, weekForecast } from './weekForecast';

const NOW = 1_800_000_000_000;
/** A week with this share already gone. */
const resetAfter = (gone: number) => NOW + WEEK_MS * (1 - gone);

describe('SETPAGE-06: what this pace leads to', () => {
  test('SETPAGE-06: slower than the week, something is left at the reset', () => {
    expect(weekForecast(25, resetAfter(0.5), NOW)).toEqual({ kind: 'lasts', leftPct: 50 });
  });
  test('SETPAGE-06b: faster than the week, it says when it ends, before the reset', () => {
    const f = weekForecast(80, resetAfter(0.5), NOW);
    expect(f).toEqual({ kind: 'ends', endsAtMs: NOW + WEEK_MS * 0.125 });
  });
  test('SETPAGE-06c: exactly on pace lasts, a full window is spent', () => {
    expect(weekForecast(50, resetAfter(0.5), NOW)).toEqual({ kind: 'lasts', leftPct: 0 });
    expect(weekForecast(100, resetAfter(0.5), NOW)).toEqual({ kind: 'spent' });
  });
  test('SETPAGE-06d: with no reading, a past reset or a week just begun it promises nothing', () => {
    expect(weekForecast(null, resetAfter(0.5), NOW)).toBeNull();
    expect(weekForecast(10, null, NOW)).toBeNull();
    expect(weekForecast(10, NOW - 1, NOW)).toBeNull();
    expect(weekForecast(10, resetAfter(0.01), NOW)).toBeNull();
  });
});
