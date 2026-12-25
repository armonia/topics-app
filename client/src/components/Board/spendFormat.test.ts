// @covers KANBAN-12
import { describe, expect, test } from 'bun:test';
import { capBoxValue, capCentsOf } from './spendFormat';

const quota = (perUsd: number) => ({ kind: 'quota' as const, perUsd });

describe('a spend cap as a share of the week', () => {
  test('leaving the box as it was never rewrites the threshold, even if the rate moved', () => {
    for (const rate of [0.045, 0.051, 0.0333]) {
      const shown = capBoxValue(3_000, quota(rate));
      expect(capCentsOf(shown, shown, quota(rate))).toBeNull();
    }
  });
  test('a written share becomes cents, an emptied box takes the cap off', () => {
    expect(capCentsOf('5', '1.4', quota(0.05))).toBe(10_000);
    expect(capCentsOf('', '1.4', quota(0.05))).toBe(0);
    expect(capCentsOf('0.0001', '', quota(0.05))).toBe(1);
  });
  test('no cap is an empty box, and without a rate nothing is shown or written', () => {
    expect(capBoxValue(0, quota(0.05))).toBe('');
    expect(capBoxValue(3_000, null)).toBe('');
    expect(capCentsOf('5', '', null)).toBeNull();
    expect(capBoxValue(1_000, quota(0.05))).toBe('0.5');
  });
});
