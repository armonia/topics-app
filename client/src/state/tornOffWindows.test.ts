/** @covers NEWTAB-ARC-06, WINDOW-06 */
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { createPaneId } from './pane/adapters';
import { usePaneStore } from './pane/store';
import type { Pane, SpaceMeta } from './pane/types';
import { isDrawnElsewhere } from './tornOffWindows';

// Bun has no DOM and the role of a window is read from its address. Removed at
// the end: a partial `window` would flip the guards of the files that follow.
const holder = globalThis as unknown as { window?: unknown };
const realWindow = holder.window;
const at = (search: string) => { holder.window = { location: { search } }; };
afterAll(() => { if (realWindow === undefined) delete holder.window; else holder.window = realWindow; });

const TORN = 'space:window-1';
const GROUP = 'space:group';
const PROJECT = createPaneId('project', '/work/clinic');
const HERE = createPaneId('project', '/work/notes');
const GROUPED = createPaneId('project', '/work/grouped');

const pane = (id: string, spaceId?: string): Pane => ({ id, type: 'project', spaceId } as Pane);
const space = (id: string): SpaceMeta => ({ id, name: id, order: 0, updatedAt: 1 });

const before = usePaneStore.getState();
beforeEach(() => {
  usePaneStore.setState({
    panes: { [PROJECT]: pane(PROJECT), [HERE]: pane(HERE, TORN), [GROUPED]: pane(GROUPED, GROUP) },
    spaces: { [TORN]: space(TORN), [GROUP]: space(GROUP) },
    groups: { 'group:default': { id: 'group:default', paneIds: [PROJECT, HERE, GROUPED], splitRatio: 1, splitAxis: 'horizontal' } },
  });
});
afterEach(() => { at(''); usePaneStore.setState({ panes: before.panes, spaces: before.spaces, groups: before.groups }); });

test('in a torn-off window the projects of the main one are elsewhere, its own is not', () => {
  at(`?space=${TORN}`);
  expect(isDrawnElsewhere(PROJECT)).toBe(true);
  expect(isDrawnElsewhere(GROUPED)).toBe(true);
  expect(isDrawnElsewhere(HERE)).toBe(false);
});

test('a project open nowhere is not elsewhere: asking for it opens it here', () => {
  at(`?space=${TORN}`);
  expect(isDrawnElsewhere(createPaneId('project', '/work/closed'))).toBe(false);
});

test('the main window reaches every group of its own by moving the focus', () => {
  expect(isDrawnElsewhere(PROJECT)).toBe(false);
  expect(isDrawnElsewhere(GROUPED)).toBe(false);
});
