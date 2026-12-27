/** @covers CHAT-04 */
import { describe, expect, test } from 'bun:test';
import { fieldCap, MIN_FIELD_CAP } from './useComposerFieldHeight';

describe('the tallest the composer field may be', () => {
  const room = { paneHeight: 1000, chrome: 80, greeting: 0 };

  test('half the pane, less what shares the block with it', () => {
    expect(fieldCap(room, false)).toBe(420);
    expect(fieldCap({ ...room, chrome: 200 }, false)).toBe(300);
  });

  test('enlarged, most of the pane', () => {
    expect(fieldCap(room, true)).toBe(720);
  });

  test('a short pane, or a phone with the keyboard up, keeps the floor', () => {
    expect(fieldCap({ paneHeight: 260, chrome: 80, greeting: 0 }, false)).toBe(MIN_FIELD_CAP);
    expect(fieldCap({ paneHeight: 0, chrome: 0, greeting: 0 }, true)).toBe(MIN_FIELD_CAP);
  });

  /** @covers KEYBOARD-04 */
  test('over the keyboard of a phone on its side it takes what is left, never less than a row', () => {
    expect(fieldCap({ paneHeight: 86, chrome: 30, greeting: 0 }, false, true)).toBe(56);
    expect(fieldCap({ paneHeight: 86, chrome: 76, greeting: 0 }, false, true)).toBe(44);
    expect(fieldCap({ paneHeight: 369, chrome: 76, greeting: 0 }, false, true)).toBe(MIN_FIELD_CAP);
  });

  test('an empty chat keeps its greeting on screen', () => {
    expect(fieldCap({ ...room, greeting: 300 }, true)).toBe(604);
  });
});
