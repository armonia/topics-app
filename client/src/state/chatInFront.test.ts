/** @covers MOBILE-CHROME-17. Which tab a project had in front, as its saved layout says it: the first frame of a reload has nothing else to ask. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { isChatPaneId, projectLayoutLocalKey } from './pane/adapters';
import { savedInnerPane } from './chatInFront';

const real = globalThis.localStorage;
const kept = new Map<string, string>();
beforeEach(() => {
  kept.clear();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); } } });
});
afterEach(() => { Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: real }); });

const PROJECT = '/tmp/shop';
const save = (layout: unknown) => kept.set(projectLayoutLocalKey(PROJECT), typeof layout === 'string' ? layout : JSON.stringify(layout));

test('the cell that had the focus answers, and the first one when none had', () => {
  const groups = [{ id: 'a', activePaneId: 'file:1' }, { id: 'b', activePaneId: 'chat:2' }];
  save({ groups, focusedGroupId: 'b' });
  expect(savedInnerPane(PROJECT)).toBe('chat:2');
  save({ groups, focusedGroupId: null });
  expect(savedInnerPane(PROJECT)).toBe('file:1');
});

test('no layout, or a broken one, is no answer', () => {
  expect(savedInnerPane(PROJECT)).toBeNull();
  save('{');
  expect(savedInnerPane(PROJECT)).toBeNull();
  save({ groups: 'no' });
  expect(savedInnerPane(PROJECT)).toBeNull();
});

test('a chat by its id: bare, inside a project or a draft, and nothing else', () => {
  for (const id of ['5f0c1a2e-0000-4000-8000-000000000001', 'chat:5f0c', 'draft:5f0c']) expect(isChatPaneId(id)).toBe(true);
  for (const id of ['__board__', 'project:/tmp/shop', 'terminal:1', 'browser:1', 'file:1', 'process-log:1']) expect(isChatPaneId(id)).toBe(false);
});
