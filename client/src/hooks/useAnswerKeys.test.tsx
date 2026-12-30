/**
 * The Enter that sends a message, pressed twice, answers no question; and under
 * a consent an Enter sends what is written in a field, never an option.
 *
 * No DOM in unit tests: the question is a box with one option, as far as the hook reads it.
 *
 * @covers ASK-16
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mount, type Harness } from '../test/reactHarness';
import { REFLEX_MS } from '../lib/answerKeys';
import { answerFromComposer, useAnswerKeys } from './useAnswerKeys';

const pane = { querySelector: () => null } as unknown as Element;
const option = { getBoundingClientRect: () => ({ top: 10, height: 20, bottom: 30 }), parentElement: null, focus() {} };
let onRoot: (e: KeyboardEvent) => void;
const root = {
  closest: () => pane, getClientRects: () => [{}], querySelector: () => null, querySelectorAll: () => [option],
  addEventListener: (type: string, fn: (e: KeyboardEvent) => void) => { if (type === 'keydown') onRoot = fn; },
  removeEventListener() {}, hasAttribute: () => true, focus() {},
} as unknown as HTMLElement;
const field = { closest: () => pane } as unknown as HTMLElement;

const answered: number[] = [];
function Question({ consent = false }: { consent?: boolean }) {
  useAnswerKeys({ current: root }, { id: 'q', recommended: 0, leaves: true, consent, onPick: (at) => { answered.push(at); } });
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
afterEach(async () => {
  harness.unmount();
  // The focus is handed on in a microtask, which still reads the page.
  await Promise.resolve();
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

/** A plain Enter on `target` inside a question that takes a consent. True: the question stopped it. */
function enterOn(target: object): boolean {
  harness.unmount();
  harness = mount(<Question consent />);
  now += 5_000;
  let stopped = false;
  onRoot({ ...enter(), target: { closest: () => null, hasAttribute: () => false, ...target }, preventDefault() { stopped = true; } } as unknown as KeyboardEvent);
  return stopped;
}

test('consent: the Enter of a written field reaches the field, whichever field it is; an empty one is stopped', () => {
  // This root has no free answer of its own (`querySelector` gives null), like a card of the board with its reply field.
  expect(enterOn({ tagName: 'INPUT', type: 'text', value: 'only the old ones' })).toBe(false);
  expect(enterOn({ tagName: 'INPUT', type: 'text', value: '' })).toBe(true);
  expect(answered).toEqual([]);
});

test('consent: an Enter on the highlighted option answers nothing and says the key that does', () => {
  const said: { anchor: unknown; text: string }[] = [];
  Object.assign(globalThis.document, { dispatchEvent: (e: CustomEvent) => { said.push(e.detail); return true; } });
  expect(enterOn({ tagName: 'BUTTON', hasAttribute: (n: string) => n === 'data-answer-option' })).toBe(true);
  expect(answered).toEqual([]);
  expect(said).toHaveLength(1);
  expect(said[0]!.anchor).toBe(option);
  expect(said[0]!.text).toMatch(/(⌘|Ctrl\+)Invio per confermare/);
});
