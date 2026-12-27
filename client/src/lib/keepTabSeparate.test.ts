/**
 * @covers BROWSER-PROFILE-04
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import * as shell from './shell/tauri';

let answer: () => Promise<unknown> = async () => true;
const asked: unknown[] = [];
const real = { ...shell };
mock.module('./shell/tauri', () => ({ ...real, tauriInvoke: (cmd: string, args: unknown) => { asked.push([cmd, args]); return answer(); } }));
const { keepTabSeparate, REBUILD_PANE_EVENT } = await import('./keepTabSeparate');

const target = new EventTarget();
const before = globalThis.window;
const rebuilt: unknown[] = [];
target.addEventListener(REBUILD_PANE_EVENT, (e) => rebuilt.push((e as CustomEvent).detail));

beforeEach(() => {
  asked.length = rebuilt.length = 0;
  (globalThis as { window?: unknown }).window = target;
});
afterEach(() => {
  (globalThis as { window?: unknown }).window = before;
  mock.module('./shell/tauri', () => real);
});

test('the tab gets its own store and its view is built again; a second time, or with no shell, nothing moves', async () => {
  expect(await keepTabSeparate('new-1')).toBe(true);
  expect(asked).toEqual([['browser_keep_separate', { id: 'new-1' }]]);
  expect(rebuilt).toEqual([{ contextId: 'new-1' }]);
  for (const other of [async () => false, async () => { throw new Error('no shell'); }]) {
    answer = other;
    expect(await keepTabSeparate('new-1')).toBe(false);
  }
  expect(rebuilt).toHaveLength(1);
});
