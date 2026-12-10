/**
 * The pause strip's detail names the numbers: points spent, the limit in
 * points and the day's quota it is a share of (card f24ddf98).
 *
 * @covers USAGE-35
 */
import { expect, test } from 'bun:test';
import { t } from '../../lib/i18n';

test('the detail line carries points spent, the limit and the day quota', () => {
  const text = t('projectPause.detail.limitPoints', 'it', { spent: '1.4', limit: '1.2', quota: '12', share: 10, used: 117 });
  expect(text).toContain('1.4 punti su 1.2');
  expect(text).toContain('10% dei 12 punti');
});

test('each extend choice names the points it makes the cap', () => {
  expect(t('projectPause.extend.choice', 'it', { pct: 20, points: '2.4' })).toBe('20% = 2.4 punti');
});
