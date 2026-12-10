/**
 * The pause strip speaks in one unit: percent of one account's week (1 point
 * = 1%). The detail line names what was used, the cap, the week of the group
 * and what can be spent today; no visible text says "punti" or "points".
 *
 * @covers USAGE-35
 */
import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { t } from '../../lib/i18n';
import { applyProjectPause, resetProjectPauses } from '../../hooks/useProjectPause';
import { boardIdForPath } from '../../lib/board';
import { ProjectPauseStrip } from './ProjectPauseStrip';
import it from '../../lib/i18n-it';
import en from '../../lib/i18n-en';

test('the detail line carries the usage, the cap, the group week and today\'s spendable share', () => {
  const text = t('projectPause.detail.limitPoints', 'it', { spent: '1,4', limit: '1,2', quota: '12', week: 600, accounts: 6 });
  expect(text).toContain("In 24 ore: 1,4% usato su un tetto di 1,2%.");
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

test('the rendered strip shows the usage, the cap and the day quota, with no points wording', () => {
  const path = '/tmp/some-project';
  resetProjectPauses();
  applyProjectPause({ projectId: boardIdForPath(path), paused: true, reason: 'limit', limit: 1.2, points24h: 1.4, dayQuotaPoints: 12, dayQuotaAccounts: 6, measureUnit: 'points' });
  const html = renderToStaticMarkup(<ProjectPauseStrip projectPath={path} surface="chat" />);
  expect(html).toMatch(/1[.,]4% usato su un tetto di 1[.,]2%/);
  expect(html).toContain('600% (6 account)');
  expect(html).toContain('12%');
  expect(html).not.toMatch(/punti|points/i);
  resetProjectPauses();
});
