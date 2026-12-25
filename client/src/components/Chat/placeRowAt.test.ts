/**
 * WHICH KEYS LET GO OF A JUMP: the ones that scroll the page, unless the thing
 * in focus takes them. The jump itself is in `tests/e2e/chat-my-messages.spec.ts`.
 *
 * @covers CHAT-MYPROMPTS-01
 */
import { describe, expect, test } from 'bun:test';
import { scrollsThePage } from './placeRowAt';

/** A key pressed with the focus on `tag`, or on nothing. */
const press = (key: string, tag: string | null = null, more: object = {}) => ({
  key, altKey: false, defaultPrevented: false, ...more,
  target: tag === null ? null : { closest: (list: string) => (list.split(', ').includes(tag) ? {} : null) },
}) as unknown as KeyboardEvent;

describe('scrollsThePage', () => {
  test('on a button only the space is the button\'s: the other keys scroll', () => {
    expect(scrollsThePage(press(' ', 'button'))).toBe(false);
    for (const key of ['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End']) expect(`${key} ${scrollsThePage(press(key, 'button'))}`).toBe(`${key} true`);
  });

  test('in a field every key is the field\'s, and with the focus nowhere each scrolls', () => {
    for (const tag of ['input', 'textarea', '[contenteditable]']) for (const key of ['PageUp', ' ']) expect(scrollsThePage(press(key, tag))).toBe(false);
    for (const key of ['PageUp', ' ', 'End']) expect(scrollsThePage(press(key))).toBe(true);
  });

  test('a key already taken, a chord with Alt and a letter do not', () => {
    expect(scrollsThePage(press('PageUp', null, { defaultPrevented: true }))).toBe(false);
    expect(scrollsThePage(press('ArrowUp', null, { altKey: true }))).toBe(false);
    expect(scrollsThePage(press('a'))).toBe(false);
  });
});
