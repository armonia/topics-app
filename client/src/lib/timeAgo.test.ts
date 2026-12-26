/**
 * The age every row of the new tab prints under its name.
 *
 * @covers NEWTAB-ARC-02
 */
import { describe, expect, test } from 'bun:test';
import { timeAgo } from './timeAgo';

const NOW = new Date(2026, 5, 10, 9, 0).getTime();
const ago = (ms: number, locale = 'en') => timeAgo(NOW - ms, NOW, locale);
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

describe('how long ago', () => {
  test('in the largest unit that fits', () => {
    expect(ago(20 * MIN)).toBe('20 minutes ago');
    expect(ago(3 * HOUR)).toBe('3 hours ago');
    expect(ago(3 * DAY)).toBe('3 days ago');
    expect(ago(400 * DAY)).toBe('last year');
  });
  test('last night is yesterday', () => expect(ago(12 * HOUR)).toBe('yesterday'));
  test('a clock ahead of ours is now, not the future', () => expect(ago(-5 * MIN)).toBe('now'));
  test('in the language asked', () => expect(ago(20 * MIN, 'it')).toBe('20 minuti fa'));
});
