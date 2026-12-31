/**
 * The reasoning translation store: a sentence the server translated replaces
 * that sentence in a row, wherever the row got its text, and nothing else.
 *
 * @covers REASONING-TRANSLATE-01
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { applyReasoningTranslations, rememberReasoningTranslation, requestReasoningTranslation, resetReasoningTranslations } from './reasoningTranslations';
import { isTranslatableSentence, splitSentences } from '../../../shared/reasoning-sentences';

const ONE = 'First I need to read the failing test and see what it expects.';
const TWO = 'Then I will check the migration file for the new column.';

beforeEach(() => resetReasoningTranslations());

describe('applyReasoningTranslations', () => {
  test('without a translation the text comes back untouched', () => {
    expect(applyReasoningTranslations(`${ONE} ${TWO}`)).toEqual({ text: `${ONE} ${TWO}`, count: 0 });
  });

  test('a translated sentence is swapped in place, the others stay original, whitespace is kept', () => {
    rememberReasoningTranslation(ONE, 'Prima devo leggere il test che fallisce.');
    const out = applyReasoningTranslations(`${ONE}\n\n${TWO}`);
    expect(out.count).toBe(1);
    expect(out.text).toBe(`Prima devo leggere il test che fallisce.\n\n${TWO}`);
  });

  test('a sentence still being written (not yet in the store) stays as it is', () => {
    rememberReasoningTranslation(ONE, 'Prima devo leggere il test.');
    const out = applyReasoningTranslations(`${ONE} Then I will chec`);
    expect(out.text).toBe('Prima devo leggere il test. Then I will chec');
  });

  test('the same pair twice is the same state', () => {
    rememberReasoningTranslation(ONE, 'Prima.');
    rememberReasoningTranslation(ONE, 'Prima.');
    expect(applyReasoningTranslations(ONE)).toEqual({ text: 'Prima.', count: 1 });
  });
});

describe('the sentence cut both sides share', () => {
  test('joining the segments gives the text back', () => {
    const text = `${ONE}\n\n${TWO} And a last one without a full stop`;
    expect(splitSentences(text).join('')).toBe(text);
  });

  test('a lone path, a number or a very short word is not worth translating', () => {
    for (const s of ['src/scripts/lib/db/db.ts', '42', 'ok.', 'Dr.']) expect(isTranslatableSentence(s)).toBe(false);
    expect(isTranslatableSentence(ONE)).toBe(true);
  });
});

/**
 * A fake server: every ask stays open until the test answers it, so the test
 * sees how many are open at the same time and in which order they left.
 */
function fakeTranslateServer() {
  const sent: string[] = [];
  const open: Array<() => void> = [];
  let inFlight = 0;
  let peak = 0;
  const fetchImpl = (_url: unknown, init?: RequestInit): Promise<Response> => {
    sent.push((JSON.parse(String(init?.body)) as { text: string }).text);
    inFlight++;
    peak = Math.max(peak, inFlight);
    return new Promise<Response>((resolve) => {
      open.push(() => {
        inFlight--;
        resolve(new Response(JSON.stringify({ available: true, sentences: [] }), { status: 200 }));
      });
    });
  };
  return {
    fetchImpl,
    sent,
    peak: () => peak,
    /** Answers the oldest open ask and lets the queue take its next step. */
    async answerNext(): Promise<void> {
      open.shift()?.();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    },
  };
}

describe('requestReasoningTranslation: one ask at a time', () => {
  const realFetch = globalThis.fetch;
  let server: ReturnType<typeof fakeTranslateServer>;
  beforeEach(() => {
    server = fakeTranslateServer();
    globalThis.fetch = server.fetchImpl as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    resetReasoningTranslations();
  });

  const blocks = [1, 2, 3, 4, 5].map((n) => `Block ${n}: I need to read the failing test and see what it expects.`);

  test('five asks: never more than one open, the newest waiting one leaves first', async () => {
    for (const b of blocks) requestReasoningTranslation(b);
    expect(server.sent).toEqual([blocks[0]!]);
    for (let i = 0; i < 5; i++) await server.answerNext();
    expect(server.peak()).toBe(1);
    // The first had the helper free; the other four went newest first.
    expect(server.sent).toEqual([blocks[0]!, blocks[4]!, blocks[3]!, blocks[2]!, blocks[1]!]);
  });

  test('a withdrawn ask that is still waiting never leaves', async () => {
    requestReasoningTranslation(blocks[0]!);
    const withdraw = requestReasoningTranslation(blocks[1]!);
    requestReasoningTranslation(blocks[2]!);
    withdraw();
    for (let i = 0; i < 3; i++) await server.answerNext();
    expect(server.sent).toEqual([blocks[0]!, blocks[2]!]);
  });

  test('two rows on the same block: one going away keeps the ask of the other', async () => {
    requestReasoningTranslation(blocks[0]!);
    const first = requestReasoningTranslation(blocks[1]!);
    requestReasoningTranslation(blocks[1]!);
    first();
    for (let i = 0; i < 2; i++) await server.answerNext();
    expect(server.sent).toEqual([blocks[0]!, blocks[1]!]);
  });
});
