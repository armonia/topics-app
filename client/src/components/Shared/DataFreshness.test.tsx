/** @covers PANELOAD-10 */
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { joinSources, type ReadState } from '../../lib/readState';
import { DataFreshness } from './DataFreshness';

const draw = (at: number | null, stale = false) => renderToStaticMarkup(createElement(DataFreshness, { at, stale, testId: 'f' }));

describe('how fresh the numbers are', () => {
  test('just read, read a while ago', () => {
    expect(draw(Date.now())).toContain('aggiornato ora');
    expect(draw(Date.now() - 3 * 60_000 - 5_000)).toContain('aggiornato 3 min fa');
  });
  test('no reading yet has no age; one that never came is said', () => {
    expect(draw(null)).toContain('Lettura in corso');
    expect(draw(null, true)).toContain('mai letto');
  });
  test('stopped is written, not only coloured', () => {
    const html = draw(Date.now() - 3 * 60_000 - 5_000, true);
    expect(html).toContain('fermo · aggiornato 3 min fa');
    expect(html).toContain('data-freshness="stale"');
  });
});

describe('several sources behind one box', () => {
  const join = (...states: ReadState[]) => joinSources(states.map((state) => ({ state, reread: () => {} }))).state;
  test('a failure wins over a wait, and «nothing» needs them all', () => {
    expect(join('ok', 'reading', 'failed')).toBe('failed');
    expect(join('ok', 'reading')).toBe('reading');
    expect(join('ok', 'ok')).toBe('ok');
  });
  test('retry asks again only what failed', async () => {
    const asked: string[] = [];
    await joinSources([
      { state: 'ok', reread: () => { asked.push('a'); } },
      { state: 'failed', reread: () => { asked.push('b'); } },
    ]).reread();
    expect(asked).toEqual(['b']);
  });
});
