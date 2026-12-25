/**
 * Taking a page out of the layout because the window record says it is a sheet
 * (`releaseArrivedSheetFromLayout`). Asked by identity, so a page nobody here
 * holds is left alone.
 * @covers TOPIC-BROWSER-01
 * @covers TOPIC-BROWSER-06
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { releaseArrivedSheetFromLayout } from './reclaimFromLayout';
import { publishProjectBrowserPanes } from '../../state/pane/adapters/projectBrowserPanes';
import { usePaneStore } from '../../state/pane/store';

describe('releaseArrivedSheetFromLayout (a page put back elsewhere)', () => {
  const PROJECT = '/tmp/release-arrived-project';
  let stopPublishing: () => void = () => {};

  beforeEach(() => {
    usePaneStore.setState({ panes: {}, groups: {}, closedStack: [], tombstones: {} });
  });
  afterEach(() => {
    stopPublishing();
    stopPublishing = () => {};
    usePaneStore.setState({ panes: {}, groups: {}, closedStack: [], tombstones: {} });
  });

  test('a PROJECT pane holding the page is reclaimed through its project window', () => {
    const reclaimed: string[] = [];
    stopPublishing = publishProjectBrowserPanes(
      PROJECT,
      [{ contextId: 'ctx-p', url: 'https://example.test/p', title: 'P' }],
      (id) => { reclaimed.push(id); },
    );

    expect(releaseArrivedSheetFromLayout('ctx-p')).toBe(true);
    expect(reclaimed).toEqual(['ctx-p']);
  });

  test('a WORKSPACE pane holding the page leaves the pane store, without an undo record', () => {
    usePaneStore.getState().dispatch({
      type: 'OPEN_PANE',
      payload: { id: 'browser:ctx-w', type: 'browser', title: 'W', groupId: 'g1' },
    });

    expect(releaseArrivedSheetFromLayout('ctx-w')).toBe(true);
    const state = usePaneStore.getState();
    expect(state.panes['browser:ctx-w']).toBeUndefined();
    expect(state.closedStack.some((c) => c.pane.id === 'browser:ctx-w')).toBe(false);
  });

  function onPhone(run: () => void): void {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { innerWidth: 390 } });
    try {
      run();
    } finally {
      if (previous) Object.defineProperty(globalThis, 'window', previous);
      else delete (globalThis as { window?: unknown }).window;
    }
  }

  test("under 768 px the tab of a page an agent's open filed stays: there is no window to show it in", () => {
    usePaneStore.getState().dispatch({
      type: 'OPEN_PANE',
      payload: { id: 'browser:ctx-phone', type: 'browser', title: 'P', groupId: 'g1' },
    });
    onPhone(() => expect(releaseArrivedSheetFromLayout('ctx-phone', 'agent')).toBe(false));
    expect(usePaneStore.getState().panes['browser:ctx-phone']).toBeDefined();
  });

  test('under 768 px a page a person took back into the window leaves the tab', () => {
    usePaneStore.getState().dispatch({
      type: 'OPEN_PANE',
      payload: { id: 'browser:ctx-back', type: 'browser', title: 'P', groupId: 'g1' },
    });
    onPhone(() => expect(releaseArrivedSheetFromLayout('ctx-back', 'user')).toBe(true));
    expect(usePaneStore.getState().panes['browser:ctx-back']).toBeUndefined();
  });

  test('a page no layout here holds touches nothing', () => {
    const reclaimed: string[] = [];
    stopPublishing = publishProjectBrowserPanes(
      PROJECT,
      [{ contextId: 'ctx-other', url: '', title: '' }],
      (id) => { reclaimed.push(id); },
    );

    expect(releaseArrivedSheetFromLayout('ctx-new')).toBe(false);
    expect(reclaimed).toEqual([]);
    expect(usePaneStore.getState().tombstones?.['browser:ctx-new']).toBeUndefined();
  });
});
