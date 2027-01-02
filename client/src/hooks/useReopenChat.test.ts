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
import { createElement, useEffect } from 'react';
import type { Topic } from '../types';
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
const GLOBALS = ['window', 'document', 'localStorage', 'fetch', 'requestAnimationFrame', 'cancelAnimationFrame', 'CSS'];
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
g.CSS = { escape: (s: string) => s };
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
const { __resetReopened, keepsItsTab, settleReopened, startReopening, useReopening, wasPutAway } = await import('../state/reopenings');
const { useAppEventBus } = await import('../app/useAppEventBus');
const { usePaneStore } = await import('../state/pane/store');
const { createPaneId } = await import('../state/pane/adapters');
const { usePanelLifecycle } = await import('./usePanelLifecycle');
const { useTopics } = await import('./useTopics');
const { undo } = await import('../contexts/UndoContext');

const realApi = { ...topicsApi };
const store = usePaneStore.getState();
const console_ = { warn: console.warn, error: console.error };
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const chat = (n: number, over: Partial<Topic> = {}): Topic =>
  ({ id: id(n), name: `Chat ${n}`, sessionKey: `topic:${n}`, archived: false, createdAt: '2027-01-01', updatedAt: '2027-01-01', ...over }) as Topic;
const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
const PROJECT = createPaneId('project', '/p');
const X = id(5);

const box = () => ({ nodeType: 1, nodeName: 'DIV', tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument: doc, addEventListener: noop, removeEventListener: noop, textContent: '', firstChild: null, lastChild: null, childNodes: [] } as unknown as Element);
let root: ReturnType<typeof createRoot> | null = null;
beforeEach(() => {
  root?.unmount();
  storage.clear();
  usePaneStore.setState(store, true);
  __resetTopicNeeds();
  __resetReopened();
  console.warn = noop;
  console.error = noop;
});
afterAll(async () => {
  root?.unmount();
  await wait(20);
  Object.assign(topicsApi, realApi);
  Object.assign(console, console_);
  usePaneStore.setState(store, true);
  for (const [k, [was]] of found) { if (found.get(k)!.length === 0) delete g[k]; else g[k] = was; }
});

interface Server { refuses: boolean; refusal: InstanceType<typeof ApiError>; hangs: boolean; readFails: boolean; reopenMs: number; byName: boolean }

/** The window of the app, as far as tabs go, on a server that holds `closed` archived. */
async function app(closed: Topic, over: Partial<Server> & { held?: boolean; projectTabClosed?: boolean; closeArchives?: boolean } = {}) {
  const server: Server = { refuses: false, refusal: new ApiError(503, 'restarting'), hangs: false, readFails: false, reopenMs: 40, byName: true, ...over };
  const db: Record<string, Topic> = { [id(9)]: chat(9), [closed.id]: closed };
  const where = (ok: (t: Topic) => boolean) => Object.fromEntries(Object.values(db).filter(ok).map((t) => [t.id, { ...t }]));
  let asked = 0;
  let writes = 0;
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
  topicsApi.archive = async (name, archived, signal) => {
    writes++;
    if (server.hangs) await new Promise((_, reject) => { signal?.addEventListener('abort', () => { reject(new Error('aborted')); }); });
    await wait(server.reopenMs);
    if (server.refuses) throw server.refusal;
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
    closePolicyRef: { current: { closeArchives: over.closeArchives ?? true, pinnedClosable: true } },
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
  root = createRoot(box());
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
    writes: () => writes,
    /** Reopened by another device, and this window was not told. */
    openElsewhere: () => { db[closed.id] = { ...db[closed.id], archived: false }; },
    /** The server's news of this chat, as a window hears it. */
    news: (archived: boolean) => { db[closed.id] = { ...db[closed.id], archived }; now.topics.applyTopicFromWS({ ...db[closed.id] }); },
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
        a.server.refuses = false;
        a.now.tab.retry();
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
  startReopening(X, async () => ({ found: 'reopened' }));
  expect(keepsItsTab({ id: X })).toBe(true);
  await wait(1);
  expect(keepsItsTab({ id: X })).toBe(false);
  expect(keepsItsTab({ id: X, isGlobalOrchestrator: true })).toBe(true);
});

describe('what the tab says', () => {
  const failed = async (over: Parameters<typeof app>[1] = {}, closed: Partial<Topic> = {}) => {
    const a = await app(chat(5, { archived: true, ...closed }), { refuses: true, ...over });
    a.link();
    await wait(150);
    expect(a.now.tab.phase).toBe('failed');
    return a;
  };

  test('reopened from elsewhere, there is nothing left to say', async () => {
    const a = await failed();
    a.news(false);
    await wait(60);
    expect(a.now.tab.phase).not.toBe('failed');
    expect(a.tabs()).toContain(X);
  });

  // Drawn apart from the window, as the chat is: nothing else redraws it.
  test('the chat is told that its mark is gone', async () => {
    const drawn: (string | undefined)[] = [];
    const Row = (): null => {
      const { phase } = useReopening(X);
      useEffect(() => { drawn.push(phase); }, [phase]);
      return null;
    };
    root = createRoot(box());
    root.render(createElement(Row));
    await wait(20);
    startReopening(X, async () => ({ found: 'failed' }));
    await wait(20);
    expect(drawn.at(-1)).toBe('failed');
    settleReopened({ [X]: chat(5) }, [X], [X]);
    await wait(20);
    expect(drawn).toEqual([undefined, 'going', 'failed', undefined]);
  });

  test('nor when it is the list that says so, and not the news', async () => {
    const a = await failed();
    a.openElsewhere();
    void a.now.topics.loadTopics();
    await wait(150);
    expect(a.now.topics.topics[X]?.archived).toBe(false);
    expect(a.now.tab.phase).toBeUndefined();
  });

  test('reopened and archived elsewhere in one breath, its tab closes', async () => {
    const a = await failed();
    a.news(false);
    a.news(true);
    await wait(100);
    expect(a.tabs()).not.toContain(X);
  });

  test('a chat of a project, once its tab is closed, is not held when another device sends it back', async () => {
    await failed({ held: true }, { projectPath: '/p' });
    expect(keepsItsTab({ id: X })).toBe(true);
    bus.dispatchEvent(new CustomEvent('topic-archive-on-close', { detail: { topicId: X } }));
    expect(keepsItsTab({ id: X })).toBe(false);
  });

  test('nor is it when the tab of its project is closed', async () => {
    const a = await failed({ held: true }, { projectPath: '/p' });
    a.now.life.handlers.handleClosePanel(PROJECT);
    await wait(60);
    expect(keepsItsTab({ id: X })).toBe(false);
  });

  test('a refusal carries the reason of the server, a server that is away has none', async () => {
    const refusal = new ApiError(409, 'Could not restore the chat worktree.', { details: 'the branch is gone', code: 'archived_worktree_unavailable' });
    expect((await failed({ refusal })).now.tab.reason).toBe('the branch is gone');
    root?.unmount();
    __resetReopened();
    expect((await failed()).now.tab.reason).toBeUndefined();
  });

  for (const held of [true, false]) {
    test(`a server that never answers counts as a failure after a while, held=${held}`, async () => {
      const a = await app(chat(5, { archived: true }), { hangs: true, held });
      const real = globalThis.setTimeout;
      globalThis.setTimeout = ((fn: () => void, ms?: number) => real(fn, ms === 20_000 ? 50 : ms)) as typeof setTimeout;
      try { a.link(); } finally { globalThis.setTimeout = real; }
      await wait(20);
      expect(a.now.tab.phase).toBe('going');
      await wait(150);
      expect(a.now.tab.phase).toBe('failed');
      expect(a.tabs()).toContain(X);
    });
  }

  test('the server did it, and its answer was lost: the chat stays open here too', async () => {
    const a = await app(chat(5, { archived: true }), { held: true, refuses: true, reopenMs: 80 });
    a.link();
    await wait(30);
    a.news(false);
    await wait(150);
    expect(a.now.topics.topics[X]?.archived).toBe(false);
    expect(a.now.tab.phase).not.toBe('failed');
  });
});

describe('closed while its reopening travels', () => {
  for (const held of [true, false]) {
    test(`it ends archived, held=${held}`, async () => {
      const a = await app(chat(5, { archived: true }), { held, reopenMs: 80 });
      a.link();
      await wait(40);
      a.now.life.handlers.handleClosePanel(X);
      await wait(20);
      // Not two requests at once: the reopening could land last.
      expect(a.writes()).toBe(1);
      await wait(350);
      expect(a.tabs()).not.toContain(X);
      expect(a.db[X].archived).toBe(true);
    });

    test(`asked for again in the meantime, it stays, held=${held}`, async () => {
      const a = await app(chat(5, { archived: true }), { held, reopenMs: 80 });
      a.link();
      await wait(40);
      a.now.life.handlers.handleClosePanel(X);
      await wait(10);
      a.link();
      await wait(400);
      expect(a.tabs()).toContain(X);
      expect(a.db[X].archived).toBe(false);
    });
  }

  test('a chat of a project, closed in there, ends archived too', async () => {
    const a = await app(chat(5, { archived: true, projectPath: '/p' }), { held: true, reopenMs: 80 });
    a.link();
    await wait(40);
    bus.dispatchEvent(new CustomEvent('topic-archive-on-close', { detail: { topicId: X } }));
    await wait(20);
    expect(a.writes()).toBe(1);
    await wait(350);
    expect(a.db[X].archived).toBe(true);
  });

  test('a chat of a project, closed and put back in there, stays', async () => {
    const a = await app(chat(5, { archived: true, projectPath: '/p' }), { held: true, reopenMs: 80 });
    a.link();
    await wait(40);
    const say = (event: string) => { bus.dispatchEvent(new CustomEvent(event, { detail: { topicId: X } })); };
    say('topic-archive-on-close');
    await wait(5);
    say('topic-unarchive-on-open');
    await wait(400);
    expect(a.db[X].archived).toBe(false);
  });

  for (const closeArchives of [true, false]) {
    test(`a chat of a project, put back by an undo, opens in its project, closeArchives=${closeArchives}`, async () => {
      const a = await app(chat(5, { archived: true, projectPath: '/p' }), { held: false, reopenMs: 80, closeArchives });
      a.link();
      await wait(40);
      a.now.life.handlers.handleClosePanel(X);
      await wait(5);
      expect(wasPutAway(X)).toBe(true);
      void undo();
      await wait(400);
      expect(wasPutAway(X)).toBe(false);
      expect(a.db[X].archived).toBe(false);
      expect(a.tabs()).toContain(PROJECT);
      expect(a.now.life.state.pendingProjectFocus?.topicId).toBe(X);
    });
  }

  test('the coordinator is archived by design, and nothing is written', async () => {
    const a = await app(chat(5, { archived: true, isGlobalOrchestrator: true }), { held: false });
    a.link();
    await wait(2);
    a.now.life.handlers.handleClosePanel(X);
    await wait(150);
    expect(a.writes()).toBe(0);
  });
});

describe('a chat that is open', () => {
  test('⇧⌘T asks nothing of the server, which may be restarting, and it stays open', async () => {
    const a = await app(chat(5), { refuses: true });
    void a.reopenLast();
    await wait(150);
    expect(a.writes()).toBe(0);
    expect(a.tabs()).toContain(X);
    expect(a.now.topics.topics[X]?.archived).toBe(false);
    expect(a.now.tab.phase).not.toBe('failed');
  });

  test('a refused reopening puts back what was there, not the opposite of what was asked', async () => {
    const a = await app(chat(5), { refuses: true });
    await a.now.topics.archiveTopic(X, false);
    await wait(30);
    expect(a.now.topics.topics[X]?.archived).toBe(false);
  });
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
