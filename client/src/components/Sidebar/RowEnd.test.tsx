/** @covers ATTN-19 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { RowEnd } from './RowEnd';

const words = (html: string) => html.replace(/<[^>]+>/g, '');
const FIVE_HOURS = Date.now() - 5 * 3_600_000 - 60_000;

describe('the time at the end of a row', () => {
  test('says a duration on a row that works or waits, an age on a quiet one', () => {
    const quiet = words(renderToStaticMarkup(<RowEnd state="still" last={FIVE_HOURS} />));
    for (const state of ['working', 'waiting'] as const) {
      expect(words(renderToStaticMarkup(<RowEnd state={state} since={FIVE_HOURS} last={Date.now()} />))).toMatch(new RegExp(`^(for|da) ${quiet}$`));
    }
  });
  test('with no beginning known it says the last activity, and never calls it a duration', () => {
    expect(words(renderToStaticMarkup(<RowEnd state="working" last={FIVE_HOURS} />))).not.toMatch(/^(for|da) /);
  });
});
