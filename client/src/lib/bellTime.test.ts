/**
 * @covers HUBBR-07
 */
import { describe, expect, test } from 'bun:test';
import { bellTimeLabel, bellTimeUnderDay } from './bellTime';

const tr = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}:${vars.n}` : key);
const now = new Date(2026, 10, 24, 12, 0).getTime();
const MIN = 60_000;
const yesterday = new Date(2026, 10, 23, 21, 26).getTime();

describe('the time of a row', () => {
  test('under its day: minutes under an hour, then the clock, never the day again', () => {
    expect(bellTimeUnderDay(now - 20_000, now, tr, 'it')).toBe('bell.time.now');
    expect(bellTimeUnderDay(now - 43 * MIN, now, tr, 'it')).toBe('bell.time.min:43');
    expect(bellTimeUnderDay(now - 61 * MIN, now, tr, 'it')).toBe('10:59');
    expect(bellTimeUnderDay(yesterday, now, tr, 'it')).toBe('21:26');
  });
  test('in «Now», where no heading says the day, a row of another day says it', () => {
    expect(bellTimeLabel(now - 43 * MIN, now, tr, 'it')).toBe('bell.time.min:43');
    expect(bellTimeLabel(now - 61 * MIN, now, tr, 'it')).toBe('10:59');
    expect(bellTimeLabel(yesterday, now, tr, 'it')).toBe('bell.time.yesterday');
  });
});
