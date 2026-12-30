/**
 * The Enter that sends a message, pressed twice, answers no question.
 *
 * No DOM in unit tests: the question is a box with one option, as far as the hook reads it.
 *
 * @covers ASK-16
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mount, type Harness } from '../test/reactHarness';
import { REFLEX_MS } from '../lib/answerKeys';
import { answerFromComposer, useAnswerKeys } from './useAnswerKeys';

const pane = {} as Element;
const option = { getBoundingClientRect: () => ({ top: 10, height: 20, bottom: 30 }), parentElement: null, focus() {} };
const root = {
  closest: () => pane, getClientRects: () => [{}], querySelector: () => null, querySelectorAll: () => [option],
  addEventListener() {}, removeEventListener() {}, hasAttribute: () => true, focus() {},
} as unknown as HTMLElement;
const field = { closest: () => pane } as unknown as HTMLElement;

const answered: number[] = [];
function Question() {
  useAnswerKeys({ current: root }, { id: 'q', recommended: 0, leaves: true, onPick: (at) => { answered.push(at); } });
  return null;
}

const enter = () => ({
  key: 'Enter', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, repeat: false, isComposing: false, keyCode: 13,
  target: field, preventDefault() {}, stopImmediatePropagation() {},
}) as unknown as KeyboardEvent;

const real = { window: globalThis.window, document: globalThis.document };
let now = 0;
let clock: ReturnType<typeof spyOn>;
let harness: Harness;
beforeEach(() => {
  Object.assign(globalThis, { window: { innerHeight: 900 }, document: { activeElement: null, body: null } });
  answered.length = 0;
  now = 10_000;
  clock = spyOn(performance, 'now').mockImplementation(() => now);
  harness = mount(<Question />);
  now += 5_000;
});
afterEach(() => {
  harness.unmount();
  clock.mockRestore();
  Object.assign(globalThis, real);
});

test('the second Enter of a double one, on the field the first has just emptied, answers nothing', () => {
  expect(answerFromComposer(enter(), field, false)).toBe(false);
  now += REFLEX_MS - 1;
  expect(answerFromComposer(enter(), field, true)).toBe(false);
  expect(answered).toEqual([]);
});

test('an Enter meant for the question answers it', () => {
  expect(answerFromComposer(enter(), field, false)).toBe(false);
  now += REFLEX_MS;
  expect(answerFromComposer(enter(), field, true)).toBe(true);
  expect(answered).toEqual([0]);
});
