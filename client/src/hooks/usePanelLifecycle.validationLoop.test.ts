/**
 * AN ARCHIVED CHAT STILL IN THE PANE STORE IS PURGED, NOT ONLY FILTERED.
 *
 * The validation effect dropped it from `openPanels` alone. REORDER_PANES is a
 * permutation and kept it in the store, Effect A mirrored it back, and the two
 * chased each other until React gave up ("Maximum update depth exceeded").
 *
 * The harness has no React nesting limit, so what is asserted is the round
 * itself: after the eviction, a store change must not put the tab back.
 *
 * @covers TOPIC-PURGE-01
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as React from 'react';
import { mount, type Harness } from '../test/reactHarness';
import { usePanelLifecycle, type UsePanelLifecycleArgs } from './usePanelLifecycle';
import { usePaneStore } from '../state/pane/store';
import type { WSMessage } from '../types';

class MemStorage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}

const g = globalThis as unknown as Record<string, unknown>;
const found = { window: g.window, fetch: g.fetch, localStorage: g.localStorage };
afterAll(() => {
  if (found.window === undefined) delete g.window;
  else g.window = found.window;
  g.fetch = found.fetch;
  if (found.localStorage === undefined) delete g.localStorage;
  else g.localStorage = found.localStorage;
});

const LIVE = { id: 'chat-live', sessionKey: 'topic:chat-live', name: 'Live' };
const GONE = { id: 'chat-gone', sessionKey: 'topic:chat-gone', name: 'Archived', archived: true };

describe('load with an archived chat still in the pane store', () => {
  const store = usePaneStore.getState();
  let harness: Harness | null = null;
  beforeEach(() => {
    const storage = new MemStorage();
    g.localStorage = storage;
    g.window = {
      localStorage: storage,
      location: { origin: 'https://app.test', href: 'https://app.test/', pathname: '/', search: '', protocol: 'https:' },
      history: { pushState: () => {}, replaceState: () => {} },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      close: () => {},
    };
    g.fetch = () => Promise.resolve(new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } }));
  });
  afterEach(() => {
    harness?.unmount();
    harness = null;
    usePaneStore.setState(store, true);
  });

  for (const isMobile of [true, false]) {
    test(`settles without the archived tab (isMobile=${isMobile})`, async () => {
      for (const id of [LIVE.id, GONE.id]) {
        usePaneStore.getState().dispatch({ type: 'OPEN_PANE', payload: { id, type: 'chat', topicId: id, groupId: 'group:default' } } as never);
      }
      const args = {
        isDetached: false, detachedTopicId: null, isMobile,
        topics: {},
        topicsLoading: true, loadTopics: () => {}, createTopic: async () => null, applyTopicFromWS: () => {},
        archiveProject: async () => true, archiveTopic: async () => true, ensureTopic: async () => null,
        workspaceProjects: [], terminalSessions: [], pruneStaleTerminalPanes: (ids: string[]) => ids,
        terminalOps: { markRecentlyCreated: () => {}, addOptimisticSession: () => {} },
        onWSMessage: (_h: (msg: WSMessage) => void) => () => {},
        sendWS: () => {}, windowId: 'loop-window',
        chatStreamHandlers: { isOwnStream: () => false, isSessionStreaming: () => false, loadHistory: () => {} },
        setSidebarCollapsed: () => {}, removeClosedTab: () => {}, closedTabs: [],
      } as unknown as UsePanelLifecycleArgs;
      const seen: Array<ReturnType<typeof usePanelLifecycle>> = [];
      const drawn: string[][] = [];
      function Pane(): null {
        const life = usePanelLifecycle(args);
        seen.push(life);
        drawn.push(life.state.openPanels);
        return null;
      }
      harness = mount(React.createElement(Pane));
      // The topics answer after the first paint, as on a real load.
      args.topics = { [LIVE.id]: LIVE, [GONE.id]: GONE } as unknown as UsePanelLifecycleArgs['topics'];
      args.topicsLoading = false;
      harness.rerender();
      for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 0));
      expect(seen[seen.length - 1]!.state.openPanels).toEqual([LIVE.id]);

      // Any later store change mirrors the store into React again. A tab the
      // validation only filtered out comes back here, and the two chase it.
      drawn.length = 0;
      usePaneStore.getState().dispatch({ type: 'FOCUS_PANE', payload: { id: LIVE.id } });
      for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 0));
      expect(drawn.filter((panels) => panels.includes(GONE.id))).toEqual([]);
      expect(usePaneStore.getState().groups['group:default']!.paneIds).toEqual([LIVE.id]);
    });
  }
});
