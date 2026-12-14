/**
 * @covers CHAT-CLOSE-01
 */
import { describe, expect, test } from 'bun:test';
import { isCloseReady } from './close-ready';

describe('isCloseReady', () => {
  test('says yes to a plain closing report', () => {
    expect(isCloseReady('Fatto. Puoi chiuderla.')).toBe(true);
  });
  test('says no to "non chiuderla"', () => {
    expect(isCloseReady('Non chiuderla: aspetta la CI.')).toBe(false);
  });
  test('says no when the report ends asking something', () => {
    expect(isCloseReady('Puoi chiuderla.\n\nApro la card?')).toBe(false);
  });
  test('says no with a "Da decidere" block', () => {
    expect(isCloseReady('Puoi chiuderla.\n\n**Da decidere**\n1. scelta A')).toBe(false);
  });
  test('says no to empty text and unrelated text', () => {
    expect(isCloseReady('')).toBe(false);
    expect(isCloseReady('Tutto ok.')).toBe(false);
  });
});
