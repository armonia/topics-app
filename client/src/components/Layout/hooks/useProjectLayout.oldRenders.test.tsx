/**
 * OLD RENDERS LET GO OF THEIR TOPICS.
 *
 * The project window hands the layout two functions born at every draw, and a
 * callback the layout had memoized held the draw it was born in. Draw after draw
 * the chain grew, and every map of all the chats ever drawn stayed alive: about
 * 3 MB of heap a minute in a window nobody touched.
 *
 * @covers MEM-CURE-03
 */
import { describe, test, expect, afterAll } from 'bun:test';
import { createElement, useMemo, useState } from 'react';
import { mount } from '../../../test/reactHarness';
import type { Pane, PaneGroup, Topic } from '../../../types';

class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string): string | null { return this.m.has(k) ? (this.m.get(k) as string) : null; }
  setItem(k: string, v: string): void { this.m.set(k, String(v)); }
  removeItem(k: string): void { this.m.delete(k); }
  clear(): void { this.m.clear(); }
  key(): string | null { return null; }
  get length(): number { return this.m.size; }
}
const gg = globalThis as Record<string, unknown>;
const saved = { window: gg.window, localStorage: gg.localStorage };
const storage = new MemoryStorage();
gg.localStorage = storage;
gg.window = { innerWidth: 1280, localStorage: storage, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } };
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete gg[k];
    else gg[k] = v;
  }
});

const { useProjectLayout } = await import('./useProjectLayout');

const DRAWS = 40;

describe('a project window drawn many times', () => {
  test('keeps the topics of the last draws, not of every draw', async () => {
    const panes = ['a', 'b'].map((id) => ({ id: `file:${id}`, type: 'file', title: id, preview: false, filePath: `/p/${id}` } as Pane));
    const group: PaneGroup = { id: 'g1', type: 'file', paneIds: ['file:a', 'file:b'], activePaneId: 'file:a' } as PaneGroup;
    const stable = {
      initial: { nonChatPanes: panes, openChatTopicIds: [], groups: [group], rows: [{ groupIds: ['g1'], widths: [1] }] },
      onWSMessage: () => () => {},
      pushClosedTab: () => {},
      removeClosedTab: () => {},
      isSessionStreaming: () => false,
      stopSession: async () => true,
      onOpenPaneSettings: () => {},
      gateRefs: { initialChatsSyncedRef: { current: true } },
    };
    const drawn: WeakRef<object>[] = [];
    let draw: (n: number) => void = () => {};
    const box: { reorder?: (ids: string[]) => void } = {};

    function Probe() {
      const [n, setN] = useState(0);
      // eslint-disable-next-line react-hooks/globals -- the test asks for the next draw from outside
      draw = setN;
      const topics = useMemo<Record<string, Topic>>(() => {
        const map = { [`t${n}`]: { id: `t${n}`, name: 'x' } as Topic };
        drawn.push(new WeakRef(map));
        return map;
      }, [n]);
      // As the project window did: functions born at every draw, in a scope that sees the layout.
      const layout = useProjectLayout({
        ...stable, topics, projectPath: '/p', focusedPanelId: null, claudeSkipPermissions: false,
        onFocusPanel: () => void n,
        onBrowserNavigateUrl: () => void n,
      });
      // eslint-disable-next-line react-hooks/immutability -- the test moves the tabs from outside
      box.reorder = (ids) => layout.handlers.reorderGroupPanes('g1', ids);
      // Nothing of the render goes into the output: the harness keeps every pass of it.
      return null;
    }

    const h = mount(createElement(Probe));
    try {
      for (let n = 1; n <= DRAWS; n += 1) {
        draw(n);
        h.rerender();
        // The chats change, then the tabs: the two memoized sides of the chain take turns.
        box.reorder!(n % 2 ? ['file:b', 'file:a'] : ['file:a', 'file:b']);
        h.rerender();
      }
      // When a map goes is the collector's choice, later with more of the suite around: a few passes more are waited for.
      // A chain that holds them never lets go, however long this waits.
      let alive = DRAWS;
      for (let i = 0; i < 100 && alive >= 8; i += 1) {
        await new Promise((r) => setTimeout(r, i < 5 ? 0 : 20));
        Bun.gc(true);
        alive = drawn.filter((r) => r.deref() !== undefined).length;
      }
      expect(drawn.length).toBeGreaterThanOrEqual(DRAWS);
      expect(alive).toBeLessThan(8);
    } finally {
      h.unmount();
    }
  });
});
