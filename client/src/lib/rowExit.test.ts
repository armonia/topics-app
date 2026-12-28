/**
 * @covers MEMGROW-03, REFRESH-01
 * A ROW'S EXIT COPY IS LET GO WITH ITS ANIMATION.
 *
 * The copy fades with a `forwards` fill and is removed when the fade ends. In
 * WebKit a finished animation that still fills stays in the document timeline
 * for good, with its target: every archived row left its copy in memory. The
 * DOM here is a fake with the slice `markRowLeaving` and `playLeftRows` touch.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { resetReducedMotionCache } from './reducedMotion';
import { markRowLeaving, playLeftRows } from './rowExit';

const g = globalThis as Record<string, unknown>;
const saved = { window: g.window, document: g.document, CSS: g.CSS };

afterEach(() => {
  g.window = saved.window;
  g.document = saved.document;
  g.CSS = saved.CSS;
  resetReducedMotionCache();
});

describe('playLeftRows', () => {
  test('cancels the exit animation once the copy is removed', async () => {
    resetReducedMotionCache();
    const fade = { cancels: 0, finished: Promise.resolve(), cancel() { this.cancels += 1; } };
    let copyRemoved = false;
    const copy = {
      style: {} as Record<string, string>,
      querySelectorAll: () => [],
      getAttributeNames: () => [],
      removeAttribute() {},
      setAttribute() {},
      offsetParent: null as unknown,
      animate: () => fade,
      remove() { copyRemoved = true; },
    };
    const column = {
      appendChild() {},
      querySelector: () => null,
      contains: () => false,
      getBoundingClientRect: () => ({ top: 0, left: 0 }),
      clientTop: 0,
      clientLeft: 0,
      scrollTop: 0,
      scrollLeft: 0,
    };
    copy.offsetParent = column;
    const row = {
      isConnected: true,
      closest: () => column,
      getBoundingClientRect: () => ({ top: 40, left: 0, width: 240, height: 28 }),
      cloneNode: () => copy,
    };
    g.document = { querySelectorAll: () => [row] };
    g.CSS = { escape: (s: string) => s };

    markRowLeaving('topic:t1');
    row.isConnected = false;
    expect(playLeftRows(column as unknown as HTMLElement)).toBe(true);
    await fade.finished;
    await Promise.resolve();
    expect(copyRemoved).toBe(true);
    expect(fade.cancels).toBe(1);
  });
});

describe('markRowLeaving', () => {
  test('marks nothing under reduced motion, so no exit can play', () => {
    resetReducedMotionCache();
    g.window = { matchMedia: () => ({ matches: true }) };
    let looked = 0;
    g.document = { querySelectorAll: () => { looked += 1; return []; } };
    g.CSS = { escape: (s: string) => s };

    markRowLeaving('topic:t1');
    expect(looked).toBe(0);
    expect(playLeftRows({} as HTMLElement)).toBe(false);
  });
});
