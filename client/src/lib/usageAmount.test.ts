// @covers CHAT-USAB-05
import { describe, expect, test } from 'bun:test';
import { usageAmount } from './usageAmount';
import { t } from './i18n';

const tr = (key: string, vars?: Record<string, string | number>) => t(key, 'it', vars);
const amount = (f: Parameters<typeof usageAmount>[0]) => usageAmount(f, 'it', tr);

describe('the unit of consumption', () => {
  test('a plan is a share of the week, whatever the list price says', () => {
    expect(amount({ quotaPct: 0.312, costCents: 40, tokens: 9_000 })).toEqual({ unit: 'quota', text: '≈0,31% sett.' });
    expect(amount({ quotaPct: 12.4 })?.text).toBe('≈12,4% sett.');
  });
  test('two decimals under 1%, one from there up, and never a bare zero', () => {
    const cases: Array<[number, string]> = [[0, '<0,01%'], [0.004, '<0,01%'], [0.01, '≈0,01%'], [0.04, '≈0,04%'], [0.99, '≈0,99%'], [0.996, '≈1,0%'], [1, '≈1,0%'], [12.34, '≈12,3%']];
    for (const [pct, share] of cases) expect(amount({ quotaPct: pct })?.text).toBe(`${share} sett.`);
  });
  test('without a history it is tokens, never dollars', () => {
    expect(amount({ costCents: 40, tokens: 88_000 })).toEqual({ unit: 'tokens', text: '88 k token' });
    expect(amount({ costCents: 40 })).toBeNull();
  });
  test('a metered API key is real money', () => {
    const a = amount({ metered: true, costCents: 40, quotaPct: 3, tokens: 9 });
    expect(a?.unit).toBe('currency');
    expect(a?.text).toMatch(/^0,40\s\$$/);
    expect(amount({ metered: true, tokens: 900 })?.unit).toBe('tokens');
  });
});
