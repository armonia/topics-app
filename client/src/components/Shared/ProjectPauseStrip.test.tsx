/**
 * The pause strip speaks in one unit: percent of one account's week (1 point
 * = 1%). The detail line names what was used, the cap, the week of the group
 * and what can be spent today; no visible text says "punti" or "points".
 *
 * @covers USAGE-35
 */
import { expect, test } from 'bun:test';
import { t } from '../../lib/i18n';
import it from '../../lib/i18n-it';
import en from '../../lib/i18n-en';

test('the detail line carries the usage, the cap, the group week and today\'s spendable share', () => {
  const text = t('projectPause.detail.limitPoints', 'it', { spent: '1,4', limit: '1,2', quota: '12', week: 600, accounts: 6 });
  expect(text).toContain("Ha usato il 1,4% in 24 ore, il tetto è 1,2%.");
  expect(text).toContain('La settimana vale 600% (6 account): oggi se ne possono spendere 12%.');
});

test('each extend choice is the new cap as a percentage', () => {
  expect(t('projectPause.extend.choice', 'it', { points: '2,4' })).toBe('2,4%');
  expect(t('projectPause.extend.pick', 'it')).toBe('Nuovo tetto nelle 24 ore:');
});

test('no visible projectPause or projectQuota string says points', () => {
  for (const [lang, dict, word] of [['it', it, /\bpunti\b/i], ['en', en, /\bpoints?\b/i]] as const) {
    for (const [key, value] of Object.entries(dict as Record<string, string>)) {
      if (!/^(projectPause|projectQuota)\./.test(key)) continue;
      expect(`${lang} ${key}: ${value}`.replace(key, "").replace(/\{\w+\}/g, "")).not.toMatch(word);
    }
  }
});
