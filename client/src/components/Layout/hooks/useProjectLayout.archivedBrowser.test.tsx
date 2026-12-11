/**
 * A project window hydrating its saved layout must not bring back the browser
 * tab of a chat that has been archived; a live chat's tab stays.
 *
 * @covers TOPIC-PURGE-01
 */
import { describe, test, expect, afterAll } from 'bun:test';
import { createElement, useEffect } from 'react';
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
type Layout = ReturnType<typeof useProjectLayout>;

const ARCHIVED = '26a6d0a2-1151-42a9-b393-cc90b5a49976';
const LIVE = '849698d9-4334-4ce8-86cd-bb46253e0301';
const browser = (id: string): Pane => ({ id: `browser:${id}`, type: 'browser', title: 't', url: 'https://x' } as Pane);
const topic = (id: string, archived: boolean) => ({ id, archived, projectPath: '/p', createdAt: '' } as unknown as Topic);

describe('project window hydration', () => {
  test("an archived chat's saved browser tab is dropped, a live one stays", () => {
    storage.clear();
    const box: { layout: Layout | null } = { layout: null };
    const panes = [browser(ARCHIVED), browser(LIVE)];
    const group = { id: 'g1', type: 'utility', paneIds: panes.map(p => p.id), activePaneId: panes[0].id } as PaneGroup;
    function Probe() {
      const layout = useProjectLayout({
        projectPath: '/p', topics: { [ARCHIVED]: topic(ARCHIVED, true), [LIVE]: topic(LIVE, false) },
        initial: { nonChatPanes: panes, openChatTopicIds: [], groups: [group], rows: [{ groupIds: ['g1'], widths: [1] }] },
        focusedPanelId: null, onWSMessage: () => () => {}, claudeSkipPermissions: false,
        onFocusPanel: () => {}, pushClosedTab: () => {}, removeClosedTab: () => {},
        isSessionStreaming: () => false, stopSession: async () => true, onOpenPaneSettings: () => {},
        gateRefs: { initialChatsSyncedRef: { current: true } },
      });
      useEffect(() => { box.layout = layout; });
      return null;
    }
    const h = mount(createElement(Probe));
    try {
      expect(box.layout!.state.panes.map(p => p.id)).toEqual([`browser:${LIVE}`]);
    } finally {
      h.unmount();
    }
  });
});
