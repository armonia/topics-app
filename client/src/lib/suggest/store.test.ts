/** @covers FILE-32 */
import { afterEach, describe, expect, test } from 'bun:test';
import { flushBoardDrafts } from '../boardDraftsIO';
import { allNotes, freshReview, hasSuggestions, saverFor, type SaveState } from './store';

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

describe('what was written is kept', () => {
  test('a note half written counts, and goes with the others', () => {
    const pending = { from: 0, to: 3, quote: 'one', note: ' why? ' };
    const review = { ...freshReview('one'), pending };
    expect(hasSuggestions(review)).toBe(true);
    expect(allNotes(review)).toEqual([{ ...pending, note: 'why?' }]);
    expect(allNotes({ ...review, pending: { ...pending, note: '  ' } })).toEqual([]);
  });

  test('a late refusal does not put the delivered text back over what was typed since', async () => {
    const landed: Array<{ text: string; sentAt: number | null }> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      landed.push(JSON.parse(String(init?.body)) as { text: string; sentAt: number | null });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const saver = saverFor('suggest-late');
    saver.save({ ...freshReview('one'), text: 'delivered', sentAt: 1 });
    saver.save({ ...freshReview('one'), text: 'typed since', sentAt: null });
    saver.unsend(1);
    await saver.flush();
    expect(landed.map((r) => r.text)).toEqual(['typed since']);

    // Nothing written since: the mark goes.
    saver.save({ ...freshReview('one'), text: 'delivered again', sentAt: 2 });
    await saver.flush();
    saver.unsend(2);
    await saver.flush();
    expect(landed.at(-1)).toMatchObject({ text: 'delivered again', sentAt: null });
  });
});
