/**
 * @covers BROWSER-PROFILE-04
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { keepTabSeparate, REBUILD_PANE_EVENT } from './keepTabSeparate';

const target = new EventTarget();
const before = globalThis.window;
const rebuilt: unknown[] = [];
target.addEventListener(REBUILD_PANE_EVENT, (e) => rebuilt.push((e as CustomEvent).detail));

beforeEach(() => {
  rebuilt.length = 0;
  (globalThis as { window?: unknown }).window = target;
});
afterEach(() => { (globalThis as { window?: unknown }).window = before; });

test('the tab gets its own store and its view is built again', async () => {
  const asked: unknown[] = [];
  expect(await keepTabSeparate('new-1', async (cmd, args) => { asked.push([cmd, args]); return true as never; })).toBe(true);
  expect(asked).toEqual([['browser_keep_separate', { id: 'new-1' }]]);
  expect(rebuilt).toEqual([{ contextId: 'new-1' }]);
});

test('separate already, or with no shell to ask, nothing moves', async () => {
  expect(await keepTabSeparate('new-1', async () => false as never)).toBe(false);
  expect(await keepTabSeparate('new-1', async () => { throw new Error('no shell'); })).toBe(false);
  expect(rebuilt).toEqual([]);
});
