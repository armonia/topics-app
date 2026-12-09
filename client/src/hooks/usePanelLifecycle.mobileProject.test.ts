/**
 * A PROJECT CHAT TAPPED WITH THE BOARD IN FRONT OPENS (LAYOUT-02, mobile).
 *
 * The phone truncates `openPanels` to `[projectPane]` and moves the focus in
 * the same click. When the project pane is already registered, nothing plants
 * the focus in the store before Effect B's REORDER wakes Effect A, which then
 * resolved the focus against the store's stale one (the board) and put it
 * back: the drawer closed, the board stayed, the chat never opened.
 *
 * Harness copied from the MOBILE-CHROME-12 test below this header.
 *
 * On the phone `openPanel` truncates `openPanels` to `[id]`: one surface,
 * so one composer in the DOM (other panes stay mounted with
 * `display:none`, and the e2e `toBeVisible` on the composer trips strict
 * mode as soon as there is more than one). A synchronous FOCUS_PANE planted
 * AFTER `openPanel` wakes Effect A (subscribed to `lastSeq`) before Effect B
 * has mirrored the truncation into the store: Effect A re-applies
 * `storeOrder` (the whole list) over `[draft]`, and the phone mounts two
 * composers.
 *
 * Mounted on the real harness, not detached: Effects A/B/C must be live.
 *
 * @covers LAYOUT-02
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

const PROJECT = '/tmp/progetto';
const CHAT = { id: 'chat-1', sessionKey: 'topic:chat-1', name: 'Del progetto', projectPath: PROJECT };

function mountMobile() {
  const handlers = new Set<(msg: WSMessage) => void>();
  const collapsed: boolean[] = [];
  const args = {
    isDetached: false, detachedTopicId: null, isMobile: true,
    topics: { [CHAT.id]: CHAT },
    topicsLoading: false, loadTopics: () => {}, createTopic: async () => null, applyTopicFromWS: () => {},
    archiveProject: async () => true, archiveTopic: async () => true, ensureTopic: async () => null,
    workspaceProjects: [], terminalSessions: [], pruneStaleTerminalPanes: (ids: string[]) => ids,
    terminalOps: { markRecentlyCreated: () => {}, addOptimisticSession: () => {} },
    onWSMessage: (h: (msg: WSMessage) => void) => { handlers.add(h); return () => { handlers.delete(h); }; },
    sendWS: () => {}, windowId: 'mobile-project-window',
    chatStreamHandlers: { isOwnStream: () => false, isSessionStreaming: () => false, loadHistory: () => {} },
    setSidebarCollapsed: ((v: boolean) => { collapsed.push(v); }) as React.Dispatch<React.SetStateAction<boolean>>,
    removeClosedTab: () => {}, closedTabs: [],
  } as unknown as UsePanelLifecycleArgs;
  const seen: Array<ReturnType<typeof usePanelLifecycle>> = [];
  function Pane(): null {
    seen.push(usePanelLifecycle(args));
    return null;
  }
  const harness: Harness = mount(React.createElement(Pane));
  return {
    get: () => seen[seen.length - 1]!,
    collapsed,
    batch: (fn: () => void) => harness.batch(fn),
    unmount: () => harness.unmount(),
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 0));
}

describe('una chat di progetto col telefono sulla board', () => {
  const store = usePaneStore.getState();
  let life: ReturnType<typeof mountMobile> | null = null;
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
    g.fetch = () => Promise.resolve(new Response(JSON.stringify(null), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  });
  afterEach(() => {
    life?.unmount();
    life = null;
    usePaneStore.setState(store, true);
  });

  test('il tap porta davanti la finestra del progetto, non resta la board', async () => {
    life = mountMobile();
    // First open registers the project pane; then the board comes to the front.
    life.batch(() => life!.get().handlers.handleTopicClick(CHAT.id));
    await settle();
    const projectPane = life.get().state.focusedPanelId;
    expect(projectPane).toMatch(/^project:/);
    life.batch(() => life!.get().handlers.handleOpenAsPage('board'));
    await settle();
    expect(life.get().state.focusedPanelId).toBe('__board__');

    // The second tap finds the pane already registered: no OPEN_PANE plants it.
    // Batched like a real tap: order and focus land in the same render.
    life.batch(() => life!.get().handlers.handleTopicClick(CHAT.id));
    await settle();
    expect(life.get().state.focusedPanelId).toBe(projectPane);
    expect(usePaneStore.getState().focusedPaneId).toBe(projectPane);
  });
});
