// @covers CHAT-USAB-05
import { describe, expect, test } from 'bun:test';
import { usageAmount } from './usageAmount';
import { t } from './i18n';

const tr = (key: string, vars?: Record<string, string | number>) => t(key, 'it', vars);
const amount = (f: Parameters<typeof usageAmount>[0]) => usageAmount(f, 'it', tr);

describe('the unit of consumption', () => {
  test('a plan is a share of the week, whatever the list price says', () => {
    expect(amount({ quotaPct: 0.312, costCents: 40, tokens: 9_000 })).toEqual({ unit: 'quota', text: '≈0,3% sett.' });
    expect(amount({ quotaPct: 12.4 })?.text).toBe('≈12% sett.');
  });
  test('a small share says so instead of rounding to zero', () => {
    expect(amount({ quotaPct: 0.099 })?.text).toBe('meno dello 0,1%');
    expect(usageAmount({ quotaPct: 0.0433 }, 'it', tr, true)?.text).toBe('≈0,04% sett.');
    expect(amount({ quotaPct: 0 })?.text).toBe('meno dello 0,1%');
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
