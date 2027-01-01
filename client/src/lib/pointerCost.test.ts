/**
 * WHAT ONE MOVE OF THE MOUSE COSTS. Two answers were looked up at every move by
 * making the engine do the work of a whole frame: a hit test for a hint that
 * almost never exists, and a selector walked over every node of every open chat.
 *
 * @covers IDLE-07
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { disabledTitleUnder } from './hoverText';
import { edgeStripHandlers } from './scrollbarGrip';

const scope = globalThis as unknown as { document?: unknown };
const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
let hitTests: number;
let under: unknown;
let selectors: string[];
let rails: unknown[];

beforeEach(() => {
  hitTests = 0;
  under = null;
  selectors = [];
  rails = [];
  Object.defineProperty(scope, 'document', {
    configurable: true,
    value: {
      elementFromPoint: () => { hitTests++; return under; },
      querySelectorAll: (selector: string) => { selectors.push(selector); return rails; },
      getElementsByClassName: () => rails,
    },
  });
});

afterEach(() => {
  if (saved) Object.defineProperty(globalThis, 'document', saved);
  else delete scope.document;
});

const over = (holds: unknown) =>
  ({ target: { querySelector: (s: string) => (s === ':scope > :disabled[title]' ? holds : null) }, clientX: 5, clientY: 5 }) as unknown as MouseEvent;

test('crossing an element with no disabled control in it asks for no hit test', () => {
  expect(disabledTitleUnder(over(null))).toBeNull();
  expect(hitTests).toBe(0);
});

test('the hint of a disabled button is still found, on the button or on its icon', () => {
  const button = { closest: () => button, matches: (s: string) => s === ':disabled' };
  under = { closest: () => button };
  expect(disabledTitleUnder(over(button))).toBe(button as unknown as Element);
  under = button;
  expect(disabledTitleUnder(over(button))).toBe(button as unknown as Element);
  // The pointer is beside it, on something that says nothing.
  under = { closest: () => null };
  expect(disabledTitleUnder(over(button))).toBeNull();
});

function rail(top: number, matches = true) {
  const marks = new Set<string>();
  const box = { top, bottom: top + 100, height: 100 };
  return {
    marks,
    matches: () => matches,
    getBoundingClientRect: () => box,
    firstElementChild: { getBoundingClientRect: () => ({ top, bottom: top + 20, height: 20 }) },
    previousElementSibling: {},
    toggleAttribute: (name: string, on: boolean) => { if (on) marks.add(name); else marks.delete(name); },
  };
}

test('a move on the resize strip walks no selector over the page, and lights the bar at its height', () => {
  const first = rail(0);
  const second = rail(200);
  const elsewhere = rail(200, false);
  rails = [elsewhere, first, second];
  const strip = rail(0);
  const { onMouseMove } = edgeStripHandlers(() => {}, () => {});
  onMouseMove({ clientY: 210, currentTarget: strip } as unknown as ReactMouseEvent<HTMLElement>);
  expect(selectors).toEqual([]);
  expect([...second.marks]).toEqual(['data-hovered']);
  expect([...first.marks, ...elsewhere.marks]).toEqual([]);
  expect([...strip.marks]).toEqual(['data-on-thumb']);
  onMouseMove({ clientY: 50, currentTarget: strip } as unknown as ReactMouseEvent<HTMLElement>);
  expect([...first.marks]).toEqual(['data-hovered']);
  expect([...second.marks, ...strip.marks]).toEqual([]);
});
