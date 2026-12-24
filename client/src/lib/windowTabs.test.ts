/** @covers WINDOW-01, WINDOW-03 */
import { describe, expect, test } from 'bun:test';
import { createWindowSpaceId, isWindowSpace, splitSaved, windowHolding } from './windowTabs';
import type { Pane, SpaceMeta } from '../state/pane/types';

const pane = (id: string, spaceId?: string): Pane => ({ id, type: 'chat', spaceId } as Pane);
const space = (id: string, deleted?: true): SpaceMeta => ({ id, name: id, order: 0, updatedAt: 1, deleted });
const TORN = createWindowSpaceId();
const panes = {
  home: pane('home'),
  'terminal:1': pane('terminal:1', TORN),
  '__board__': pane('__board__', TORN),
  grouped: pane('grouped', 'space:g'),
  orphan: pane('orphan', 'space:dead'),
};
const spaces = { [TORN]: space(TORN), 'space:g': space('space:g'), 'space:dead': space('space:dead', true) };

describe('windowHolding', () => {
  const main = { panes, spaces, ownSpace: null, spaceWindows: new Map([[TORN, 'space-1']]) };

  test('from the main window, a tab of any kind answers with its own window', () => {
    expect(windowHolding('terminal:1', main)).toBe('space-1');
    expect(windowHolding('__board__', main)).toBe('space-1');
  });

  test('a tab of this window, of a group shown here, or open nowhere is not elsewhere', () => {
    expect(windowHolding('home', main)).toBeNull();
    expect(windowHolding('grouped', main)).toBeNull();
    expect(windowHolding('orphan', main)).toBeNull();
    expect(windowHolding('closed', main)).toBeNull();
  });

  test('from a torn-off window everything without a window is in the main one', () => {
    const torn = { panes, spaces, ownSpace: TORN, spaceWindows: new Map<string, string>() };
    expect(windowHolding('terminal:1', torn)).toBeNull();
    expect(windowHolding('home', torn)).toBe('main');
    expect(windowHolding('grouped', torn)).toBe('main');
  });

  test('a window that died is no longer an answer', () => {
    expect(windowHolding('terminal:1', { ...main, spaceWindows: new Map() })).toBeNull();
  });
});

test('only the group of a torn-off window is recognised as one', () => {
  expect(isWindowSpace(TORN)).toBe(true);
  expect(isWindowSpace('space:3f0')).toBe(false);
  expect(isWindowSpace(null)).toBe(false);
});

describe('the windows of the last run', () => {
  const saved = (n: number) => Array.from({ length: n }, (_, i): [string, { x: number; y: number; w: number; h: number; used: number }] => [`space:${i}`, { x: 0, y: 0, w: 900, h: 700, used: i }]);

  test('the last four used open again, the others are named and none is left out', () => {
    for (const n of [0, 4, 5, 9]) {
      const { reopen, closed } = splitSaved(saved(n));
      expect(reopen.map(([space]) => space)).toEqual(saved(n).map(([space]) => space).reverse().slice(0, 4));
      expect([...reopen.map(([space]) => space), ...closed].sort()).toEqual(saved(n).map(([space]) => space).sort());
    }
  });

  test('a list written before the time was kept still opens', () => {
    const old = saved(5).map(([space, { used: _, ...frame }]): [string, typeof frame] => [space, frame]);
    expect(splitSaved(old).reopen).toHaveLength(4);
    expect(splitSaved(old).closed).toHaveLength(1);
  });
});
