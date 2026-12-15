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

test('the detail line carries the usage, the cap, and the base of the percentage', () => {
  const text = t('projectPause.detail.limitPoints', 'it', { spent: '1,4', limit: '1,2' });
  expect(text).toContain("In 24 ore: 1,4% usato su un tetto di 1,2%.");
  expect(text).toContain('La percentuale è sulla settimana di un account.');
});

test('the extend question asks for the new cap in 24 hours', () => {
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

// The base of a limit is one account's week: a text that still calls it today's share (the sidebar meter's tooltip did) tells the person the wrong number.
test("no projectPause, projectQuota or quotaDefault string names today's share", () => {
  for (const [lang, dict, word] of [['it', it, /\boggi\b/i], ['en', en, /\btoday\b/i]] as const) {
    for (const [key, value] of Object.entries(dict as Record<string, string>)) {
      if (!/^(projectPause|projectQuota|quotaDefault)\./.test(key)) continue;
      expect(`${lang} ${key}: ${value.replace(/\{\w+\}/g, "")}`).not.toMatch(word);
    }
  }
});

test('the rendered strip shows the usage, the cap and the base of the percentage, with no points wording', () => {
  const path = '/tmp/some-project';
  resetProjectPauses();
  applyProjectPause({ projectId: boardIdForPath(path), paused: true, reason: 'limit', limit: 1.2, points24h: 1.4, measureUnit: 'points' });
  const html = renderToStaticMarkup(<ProjectPauseStrip projectPath={path} surface="chat" />);
  expect(html).toMatch(/1[.,]4% usato su un tetto di 1[.,]2%/);
  expect(html).toContain('sulla settimana di un account');
  expect(html).toContain('100%'); // each extend choice is the new cap as a percentage
  expect(html).not.toMatch(/punti|points/i);
  resetProjectPauses();
});
