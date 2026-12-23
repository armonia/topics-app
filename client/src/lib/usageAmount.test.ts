// @covers CHAT-USAB-05
import { describe, expect, test } from 'bun:test';
import { spendWords, usageAmount, USAGE_WORDS } from '../../../shared/usage-amount';
import { ensureLocaleLoaded, t } from './i18n';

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

describe('the same figures in a sentence the server writes', () => {
  test('its words are the catalogue ones, in both languages', async () => {
    await ensureLocaleLoaded('en');
    for (const locale of ['it', 'en'] as const) for (const [key, text] of Object.entries(USAGE_WORDS[locale])) expect(t(key, locale)).toBe(text);
  });
  test('a spend and its cap come in quota with the measured rate', () => {
    const f = { spentCents: 2740, capCents: 2500, tokens: 1_200_000, pointsPerUsd: 0.05 };
    expect(spendWords(f, 'it')).toEqual({ spent: '≈1,4% sett.', cap: '≈1,3% sett.' });
    expect(spendWords(f, 'en')).toEqual({ spent: '≈1.4% wk', cap: '≈1.3% wk' });
  });
  test('without a rate both are tokens, and without tokens nothing is said', () => {
    expect(spendWords({ spentCents: 2740, capCents: 2500, tokens: 1_200_000, pointsPerUsd: null }, 'it')).toEqual({ spent: '1,2 M token', cap: '≈1,1 M token' });
    expect(spendWords({ spentCents: 2740, capCents: 2500 }, 'it')).toEqual({ spent: null, cap: null });
  });
});
