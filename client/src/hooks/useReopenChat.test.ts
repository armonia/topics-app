/**
 * A closed chat the person opens keeps its tab until the server has reopened it.
 *
 * With React itself and answers that take time: on a synchronous renderer an answer
 * is drawn before the next question leaves, and neither the tab that blinked away nor
 * the 85 requests of one second could be seen.
 *
 * @covers ARCHIVE-BOOT-01 TOPIC-PURGE-01
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import type { Topic } from '../types';
import type { ToastApi } from '../components/Shared/Toast';
import type { ClosedTabRecord } from '../state/pane/adapters/closedTabRecord';
import type { UsePanelLifecycleArgs } from './usePanelLifecycle';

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
const GLOBALS = ['window', 'document', 'localStorage', 'fetch', 'requestAnimationFrame', 'cancelAnimationFrame'];
const found = new Map(GLOBALS.map((k) => [k, k in g ? [g[k]] : []]));
const noop = () => {};
const bus = new EventTarget();
const storage = new MemStorage();
const doc: Record<string, unknown> = {
  nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, visibilityState: 'visible', body: {},
  documentElement: { style: {}, classList: { add: noop, remove: noop, toggle: noop } },
  querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, createElement: () => ({ setAttribute: noop, style: {} }),
};
g.localStorage = storage;
g.requestAnimationFrame = (fn: (t: number) => void) => setTimeout(() => { fn(Date.now()); }, 4);
g.cancelAnimationFrame = (h: ReturnType<typeof setTimeout>) => { clearTimeout(h); };
g.fetch = () => Promise.resolve(new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } }));
g.window = {
  document: doc, localStorage: storage, HTMLIFrameElement: class {}, getSelection: () => null, close: noop,
  requestIdleCallback: (fn: () => void) => { fn(); return 0; },
  requestAnimationFrame: g.requestAnimationFrame, cancelAnimationFrame: g.cancelAnimationFrame,
  addEventListener: bus.addEventListener.bind(bus), removeEventListener: bus.removeEventListener.bind(bus), dispatchEvent: bus.dispatchEvent.bind(bus),
  matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), history: { pushState: noop, replaceState: noop },
  location: { protocol: 'https:', search: '', hash: '', href: 'https://app.test/', origin: 'https://app.test', pathname: '/' },
};
g.document = doc;
doc.defaultView = g.window;

const { createRoot } = await import('react-dom/client');
const { topicsApi } = await import('../lib/api');
const { ApiError } = await import('../lib/apiBase');
const { __resetTopicNeeds, topicsOfPanes, useNeedTopics } = await import('../state/topicNeeds');
const { __resetReopened, keepsItsTab, startReopening, useReopening } = await import('../state/reopenings');
const { setAppToast } = await import('../state/appToast');
const { useAppEventBus } = await import('../app/useAppEventBus');
const { usePaneStore } = await import('../state/pane/store');
const { createPaneId } = await import('../state/pane/adapters');
const { usePanelLifecycle } = await import('./usePanelLifecycle');
const { useTopics } = await import('./useTopics');

const realApi = { ...topicsApi };
const store = usePaneStore.getState();
const console_ = { warn: console.warn, error: console.error };
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const chat = (n: number, over: Partial<Topic> = {}): Topic =>
  ({ id: id(n), name: `Chat ${n}`, sessionKey: `topic:${n}`, archived: false, createdAt: '2027-01-01', updatedAt: '2027-01-01', ...over }) as Topic;
const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
const PROJECT = createPaneId('project', '/p');
const X = id(5);

let root: ReturnType<typeof createRoot> | null = null;
let retries: Array<() => void> = [];
beforeEach(() => {
  root?.unmount();
  storage.clear();
  usePaneStore.setState(store, true);
  __resetTopicNeeds();
  __resetReopened();
  retries = [];
  setAppToast({ error: (_m, _d, action) => { retries.push(action!.onClick); } } as Partial<ToastApi> as ToastApi);
  console.warn = noop;
  console.error = noop;
});
afterAll(async () => {
  root?.unmount();
  await wait(20);
  Object.assign(topicsApi, realApi);
  Object.assign(console, console_);
  setAppToast(null);
  usePaneStore.setState(store, true);
  for (const [k, [was]] of found) { if (found.get(k)!.length === 0) delete g[k]; else g[k] = was; }
});

interface Server { refuses: boolean; readFails: boolean; reopenMs: number; byName: boolean }

/** The window of the app, as far as tabs go, on a server that holds `closed` archived. */
async function app(closed: Topic, over: Partial<Server> & { held?: boolean; projectTabClosed?: boolean } = {}) {
  const server: Server = { refuses: false, readFails: false, reopenMs: 40, byName: true, ...over };
  const db: Record<string, Topic> = { [id(9)]: chat(9), [closed.id]: closed };
  const where = (ok: (t: Topic) => boolean) => Object.fromEntries(Object.values(db).filter(ok).map((t) => [t.id, { ...t }]));
  let asked = 0;
  let draws = 0;
  topicsApi.getAll = async () => { await wait(3); return { topics: where((t) => !t.archived) } as Awaited<ReturnType<typeof topicsApi.getAll>>; };
  topicsApi.getArchiveSample = async () => { await wait(3); return { topics: over.held ? where((t) => t.archived) : {}, part: true } as Awaited<ReturnType<typeof topicsApi.getAll>>; };
  topicsApi.getNamed = async (names) => { asked++; const answer = where((t) => names.includes(t.id)); await wait(8); return server.byName ? answer : null; };
  topicsApi.get = async (name) => {
    await wait(5);
    if (server.readFails) throw new ApiError(502, 'restarting');
    if (!db[name]) throw new ApiError(404, 'Topic not found');
    return { ...db[name] };
  };
  topicsApi.archive = async (name, archived) => {
    await wait(server.reopenMs);
    if (server.refuses) throw new ApiError(503, 'restarting');
    return { ...(db[name] = { ...db[name], archived: archived !== false }) };
  };

  const { dispatch } = usePaneStore.getState();
  const open = (pane: object) => { dispatch({ type: 'OPEN_PANE', payload: { ...pane, groupId: 'group:default' } } as never); };
  open({ id: id(9), type: 'chat', topicId: id(9) });
  if (over.projectTabClosed) {
    open({ id: PROJECT, type: 'project', projectPath: '/p' });
    dispatch({ type: 'CLOSE_PANE', payload: { id: PROJECT, groupId: 'group:default', groupIndex: 1 } } as never);
  }

  const now: { topics: ReturnType<typeof useTopics>; life: ReturnType<typeof usePanelLifecycle>; tab: ReturnType<typeof useReopening> } = {} as never;
  const seen: boolean[] = [];
  const terminals: string[] = [];
  const topicsRef = { current: {} as Record<string, Topic> };
  const fixed = {
    isDetached: false, detachedTopicId: null, isMobile: false, workspaceProjects: [], terminalSessions: [], pruneStaleTerminalPanes: (ids: string[]) => ids,
    terminalOps: { markRecentlyCreated: noop, addOptimisticSession: noop }, onWSMessage: () => noop, sendWS: noop, windowId: 'w',
    chatStreamHandlers: { isOwnStream: () => false, isSessionStreaming: () => false, loadHistory: noop }, setSidebarCollapsed: noop, removeClosedTab: noop, closedTabs: [],
  };
  const clicks = {
    handleProjectClick: noop, handleTerminalClick: (s: string) => { terminals.push(s); }, handleTopicClick: noop, handleQuickCreateTopic: noop,
    handleQuickCreateTerminal: noop, handleOpenBoard: noop, claudeSkipPermissions: false, topicsRef, terminalSessions: [],
  };
  const keep = (next: typeof now) => { Object.assign(now, next); topicsRef.current = next.topics.topics; draws++; seen.push(next.life.state.openPanels.includes(closed.id)); };
  function App(): null {
    const topics = useTopics();
    const life = usePanelLifecycle({ ...fixed, ...topics, topicsLoading: topics.loading } as unknown as UsePanelLifecycleArgs);
    useNeedTopics(topicsOfPanes(life.state.openPanels));
    useAppEventBus({ ...clicks, ensureTopic: topics.ensureTopic } as unknown as Parameters<typeof useAppEventBus>[0]);
    keep({ topics, life, tab: useReopening(closed.id) });
    return null;
  }
  root = createRoot({ nodeType: 1, nodeName: 'DIV', tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument: doc, addEventListener: noop, removeEventListener: noop, textContent: '', firstChild: null, lastChild: null, childNodes: [] } as unknown as Element);
  root.render(createElement(App));
  await wait(60);
  const start = { asked, draws };
  seen.length = 0;
  return {
    now, server, db, terminals,
    tabs: () => now.life.state.openPanels,
    /** Whether the tab, once drawn, was ever taken away. */
    blinked: () => seen.slice(seen.indexOf(true)).includes(false),
    asked: () => asked - start.asked,
    draws: () => draws - start.draws,
    link: () => { bus.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId: closed.id, mode: 'permanent', reveal: true } })); },
    subagentRow: () => { bus.dispatchEvent(new CustomEvent('topics:open-terminal-pane', { detail: { sessionId: closed.id, name: 'x' } })); },
    /** ⇧⌘T on the tab of this chat. */
    reopenLast: () => now.life.handlers.handleReopenClosedTab({
      id: 'r', closedAt: 1, groupId: 'group:default', groupIndex: 1, level: 'app', pane: { id: closed.id, type: 'chat', topicId: closed.id, title: 'x' },
    } as ClosedTabRecord),
  };
}

for (const held of [false, true]) {
  const where = held ? 'held by the window' : 'not held by the window';
  describe(`a closed chat ${where}`, () => {
    for (const road of ['link', 'reopenLast'] as const) {
      const by = road === 'link' ? 'a link' : '⇧⌘T';

      test(`${by}: it opens, and its tab never goes away`, async () => {
        const a = await app(chat(5, { archived: true }), { held });
        void a[road]();
        await wait(150);
        expect(a.tabs()).toContain(X);
        expect(a.blinked()).toBe(false);
        expect(a.db[X].archived).toBe(false);
      });

      test(`${by}: its project opens with it, even after its tab was closed`, async () => {
        const a = await app(chat(5, { archived: true, projectPath: '/p' }), { held, projectTabClosed: true });
        void a[road]();
        await wait(200);
        expect(a.tabs().filter((t) => t === PROJECT)).toHaveLength(1);
        expect(a.now.life.state.pendingProjectFocus?.topicId).toBe(X);
      });

      test(`${by}: refused, its tab stays and says so, and the retry reopens it`, async () => {
        const a = await app(chat(5, { archived: true }), { held, refuses: true });
        void a[road]();
        await wait(150);
        expect(a.tabs()).toContain(X);
        expect(a.blinked()).toBe(false);
        expect(a.now.tab.phase).toBe('failed');
        expect(retries).toHaveLength(1);
        a.server.refuses = false;
        retries[0]();
        await wait(150);
        expect(a.tabs()).toContain(X);
        expect(a.db[X].archived).toBe(false);
        expect(a.now.topics.topics[X]?.archived).toBe(false);
      });
    }

    test('the person moves to another tab meanwhile: the project still opens on that chat, and takes no focus', async () => {
      const a = await app(chat(5, { archived: true, projectPath: '/p' }), { held, projectTabClosed: true });
      a.link();
      await wait(10);
      a.now.life.handlers.handleFocusPanel(id(9));
      await wait(200);
      expect(a.tabs()).toContain(PROJECT);
      expect(a.now.life.state.pendingProjectFocus?.topicId).toBe(X);
      expect(a.now.life.state.focusedPanelId).toBe(id(9));
    });

    test('once reopened, closed elsewhere it closes here like any other', async () => {
      const a = await app(chat(5, { archived: true }), { held });
      a.link();
      await wait(150);
      a.now.topics.applyTopicFromWS(chat(5, { archived: true }));
      await wait(60);
      expect(a.tabs()).not.toContain(X);
    });

    test('a closed sub-agent opens as a chat, and stays', async () => {
      const a = await app(chat(5, { archived: true, subagentOf: 'topic:9' }), { held });
      a.subagentRow();
      await wait(200);
      expect(a.terminals).toEqual([]);
      expect(a.tabs()).toContain(X);
      expect(a.db[X].archived).toBe(false);
    });

    test('the coordinator opens, and stays archived on the server', async () => {
      const a = await app(chat(5, { archived: true, isGlobalOrchestrator: true }), { held });
      a.link();
      await wait(150);
      expect(a.tabs()).toContain(X);
      expect(a.db[X].archived).toBe(true);
    });
  });
}

test('a chat reopened and closed again before it was drawn keeps no tab; the coordinator does', async () => {
  startReopening(X, async () => 'reopened', noop);
  expect(keepsItsTab({ id: X })).toBe(true);
  await wait(1);
  expect(keepsItsTab({ id: X })).toBe(false);
  expect(keepsItsTab({ id: X, isGlobalOrchestrator: true })).toBe(true);
});

describe('what the server is asked', () => {
  test('the first read fails: the tab stays, and is not told that the chat does not exist', async () => {
    const a = await app(chat(5, { archived: true }), { readFails: true });
    a.link();
    await wait(150);
    expect(a.tabs()).toContain(X);
    expect(a.now.tab.phase).toBe('failed');
  });

  test('a deleted chat is no failure: nothing to try again', async () => {
    const a = await app(chat(5, { archived: true }));
    delete a.db[X];
    a.link();
    await wait(150);
    expect(a.now.tab.phase).toBeUndefined();
    expect(retries).toEqual([]);
  });

  for (const refuses of [false, true]) {
    test(`while a reopening ${refuses ? 'that fails ' : ''}travels nobody asks for the chat again and again`, async () => {
      const a = await app(chat(5, { archived: true }), { reopenMs: 400, refuses });
      a.link();
      await wait(600);
      expect(a.asked()).toBeLessThanOrEqual(1);
      expect(a.draws()).toBeLessThan(12);
    });
  }

  test('a server that cannot be asked by name is asked once', async () => {
    const a = await app(chat(5, { archived: true }), { byName: false });
    usePaneStore.getState().dispatch({ type: 'OPEN_PANE', payload: { id: id(6), type: 'chat', topicId: id(6), groupId: 'group:default' } } as never);
    await wait(60);
    for (let n = 10; n < 14; n++) { a.now.topics.applyTopicFromWS(chat(n)); await wait(15); }
    expect(a.asked()).toBe(1);
    expect(a.tabs()).toContain(id(6));
  });
});
