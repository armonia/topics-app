/** @covers FILE-32 */
import { afterEach, describe, expect, test } from 'bun:test';
import { flushBoardDrafts } from '../boardDraftsIO';
import { freshReview, saverFor, type SaveState } from './store';

const REAL_FETCH = globalThis.fetch;
afterEach(() => { globalThis.fetch = REAL_FETCH; });
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('saverFor', () => {
  test('a text closed unsaved and opened again never sends the older text after the newer', async () => {
    let up = false;
    const landed: string[] = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (up) landed.push((JSON.parse(String(init?.body)) as { text: string }).text);
      return new Response('{}', { status: up ? 200 : 503 });
    }) as typeof fetch;
    const review = (text: string) => ({ ...freshReview('one'), text });

    // Two openings of the same text, the first closed while the server was down.
    const first = saverFor('suggest-test');
    first.save(review('older'));
    await first.flush();
    const states: SaveState[] = [];
    const again = saverFor('suggest-test');
    again.listen((s) => states.push(s));
    // It says at once that the older text has not reached the server.
    expect(states).not.toEqual(['saved']);
    again.save(review('newer'));
    up = true;
    // The page hides: every queued write leaves at once.
    flushBoardDrafts();
    await settle();

    expect(landed).toEqual(['newer']);
    expect(states.at(-1)).toBe('saved');
  });
});
