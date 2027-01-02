/**
 * @covers TOPIC-BROWSER-06
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { openInTopicWindow, registerTopicWindowDoor } from '../../lib/topicWindowDoor';
import { usePaneStore } from '../../state/pane/store';
import { claimAgentPage, closeAgentSheet, fileOrderedChatPage, installUnmountedChatFiler, reuniteDoubledPages, type AgentPageDeps } from './agentPageFiling';
import { loadTopicWindowStore } from './topicBrowserWindowLazy';
import { __resetTopicWindows } from '../../state/topicBrowserWindow';
import { getOffScreenPages, releaseOffScreenPages } from '../../state/offScreenAgentPages';

const CHAT = 'chat-off-screen';
const PROJECT_CHAT = 'project-chat-off-screen';
const PARENT = 'parent-chat';
const originalFetch = globalThis.fetch;
let uninstall = (): void => {};
let deps: AgentPageDeps;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
  deps = {
    isMobile: false,
    topics: {
      [CHAT]: {},
      [PROJECT_CHAT]: { projectPath: '/work/demo' },
      [PARENT]: {},
    },
    layoutHolds: () => false,
  };
  uninstall = installUnmountedChatFiler(() => deps);
});

afterEach(() => {
  uninstall();
  globalThis.fetch = originalFetch;
  __resetTopicWindows();
  releaseOffScreenPages(() => true);
});

async function sheetsOf(topicId: string) {
  const store = await loadTopicWindowStore();
  await settle();
  return store.getTopicWindow(topicId);
}

describe('an agent page belongs to its chat, on screen or not', () => {
  for (const chat of [CHAT, PROJECT_CHAT]) {
    it(`files a force-open into the minimized window of ${chat}`, async () => {
      expect(claimAgentPage({ contextId: chat, url: 'https://example.test/a' }, deps)).toBe(true);
      expect(await sheetsOf(chat)).toMatchObject({
        mode: 'min',
        tabs: [{ contextId: chat, url: 'https://example.test/a', openedBy: 'agent' }],
      });
    });
  }

  it('files a sub-agent page into the parent chat', async () => {
    expect(claimAgentPage({ contextId: 'child', hostTopicId: PARENT, url: 'https://example.test/c' }, deps)).toBe(true);
    expect((await sheetsOf(PARENT)).tabs.map((t) => t.contextId)).toEqual(['child']);
  });

  it('takes a navigate for a chat with no door', () => {
    expect(openInTopicWindow(CHAT, { contextId: CHAT, url: 'https://example.test/a', openedBy: 'agent' })).toBe(true);
    expect(openInTopicWindow(CHAT, { contextId: 'link', url: 'https://example.test/l', openedBy: 'link' })).toBe(false);
  });

  it('leaves the layout road alone on a phone, for an unknown or archived chat, and for a page a layout holds', () => {
    const frame = { contextId: CHAT, url: 'https://example.test/a' };
    const wide = deps;
    deps = { ...wide, isMobile: true };
    expect(claimAgentPage(frame, deps)).toBe(false);
    deps = wide;
    expect(claimAgentPage({ contextId: 'term-1', url: frame.url }, deps)).toBe(false);
    deps = { ...deps, topics: { [CHAT]: { archived: true } } };
    expect(claimAgentPage(frame, deps)).toBe(false);
    deps = { ...deps, topics: { [CHAT]: {} }, layoutHolds: () => true };
    expect(claimAgentPage(frame, deps)).toBe(false);
  });

  it('reunites a page that is both a pane and a sheet, but never the focused one', async () => {
    const store = await loadTopicWindowStore();
    await store.ensureTopicWindowLoaded(CHAT);
    store.topicBrowserWindow.open(CHAT, { contextId: CHAT, url: 'https://example.test/a', openedBy: 'agent' });
    const released: string[] = [];
    const release = (id: string) => { released.push(id); return true; };
    const done = new Set<string>();
    const paneIds = [`browser:${CHAT}`, 'browser:term-1'];
    await reuniteDoubledPages(paneIds, { topics: deps.topics, focusedPaneId: `browser:${CHAT}` }, done, release);
    expect(released).toEqual([]);
    await reuniteDoubledPages(paneIds, { topics: deps.topics, focusedPaneId: null }, done, release);
    expect(released).toEqual([CHAT]);
  });

  it('leaves a doubled page alone while a layout shows it, then moves it off screen', async () => {
    const store = await loadTopicWindowStore();
    await store.ensureTopicWindowLoaded(CHAT);
    store.topicBrowserWindow.open(CHAT, { contextId: CHAT, url: 'https://example.test/a', openedBy: 'agent' });
    const released: string[] = [];
    const release = (id: string) => { released.push(id); return true; };
    let visible = true;
    const now = { topics: deps.topics, focusedPaneId: null, onScreen: () => visible, holdsNativeView: () => true };
    const done = new Set<string>();
    expect(await reuniteDoubledPages([`browser:${CHAT}`], now, done, release)).toBe(true);
    expect(released).toEqual([]);
    expect(getOffScreenPages()).toEqual([]);
    visible = false;
    expect(await reuniteDoubledPages([`browser:${CHAT}`], now, done, release)).toBe(false);
    expect(released).toEqual([CHAT]);
    expect(getOffScreenPages()).toEqual([{ topicId: CHAT, contextId: CHAT, url: 'https://example.test/a' }]);
  });

  it('does not wait on a visible pane while the chat is on screen too', async () => {
    const store = await loadTopicWindowStore();
    await store.ensureTopicWindowLoaded(CHAT);
    store.topicBrowserWindow.open(CHAT, { contextId: CHAT, url: 'https://example.test/a', openedBy: 'agent' });
    const released: string[] = [];
    const release = (id: string) => { released.push(id); return true; };
    const close = registerTopicWindowDoor(CHAT, () => true);
    const now = { topics: deps.topics, focusedPaneId: null, onScreen: () => true, holdsNativeView: () => true };
    expect(await reuniteDoubledPages([`browser:${CHAT}`], now, new Set(), release)).toBe(false);
    close();
    expect(released).toEqual([CHAT]);
    expect(getOffScreenPages()).toEqual([]);
  });

  it('keeps a pane on screen through the first read of the window that also holds it', async () => {
    const paneId = `browser:${CHAT}`;
    globalThis.fetch = (async () => Response.json({
      value: { mode: 'min', tabs: [{ contextId: CHAT, url: 'https://example.test/a', openedBy: 'agent' }], activeContextId: CHAT, promoted: [] },
    })) as unknown as typeof fetch;
    const shell = { getAttribute: () => paneId, getClientRects: () => [{}] };
    const originalDocument = globalThis.document;
    globalThis.document = { querySelectorAll: () => [shell] } as unknown as Document;
    usePaneStore.setState({ panes: { [paneId]: { id: paneId, type: 'browser' } } } as never);
    try {
      expect((await sheetsOf(CHAT)).tabs).toEqual([]);
      await (await loadTopicWindowStore()).ensureTopicWindowLoaded(CHAT);
      expect((await sheetsOf(CHAT)).tabs).toHaveLength(1);
      expect(usePaneStore.getState().panes[paneId]).toBeDefined();
    } finally {
      globalThis.document = originalDocument;
      usePaneStore.setState({ panes: {} });
    }
  });

  it('keeps a native view for a page filed off screen, where this window holds them', async () => {
    deps = { ...deps, holdsNativeView: (id) => id === CHAT };
    claimAgentPage({ contextId: CHAT, url: 'https://example.test/a' }, deps);
    claimAgentPage({ contextId: 'child', hostTopicId: PARENT, url: 'https://example.test/c' }, deps);
    await sheetsOf(PARENT);
    await sheetsOf(CHAT);
    expect(getOffScreenPages().map((p) => p.contextId)).toEqual([CHAT]);
    await closeAgentSheet(CHAT);
    expect(getOffScreenPages()).toEqual([]);
  });

  it('follows a filed page without bringing it to the front again', async () => {
    claimAgentPage({ contextId: 'one', hostTopicId: PARENT, url: 'https://example.test/1' }, deps);
    claimAgentPage({ contextId: 'two', hostTopicId: PARENT, url: 'https://example.test/2' }, deps);
    await sheetsOf(PARENT);
    claimAgentPage({ contextId: 'one', hostTopicId: PARENT, url: 'https://example.test/1b' }, deps);
    const window = await sheetsOf(PARENT);
    expect(window.activeContextId).toBe('two');
    expect(window.tabs.map((t) => t.url)).toEqual(['https://example.test/1b', 'https://example.test/2']);
  });

  it('closes the sheet when the agent closes its page', async () => {
    claimAgentPage({ contextId: 'child', hostTopicId: PARENT, url: 'https://example.test/c' }, deps);
    await sheetsOf(PARENT);
    await closeAgentSheet('child', PARENT);
    expect((await sheetsOf(PARENT)).tabs).toEqual([]);
  });
});

/** @covers NATDEL-06 */
describe('the server orders a background page for a chat', () => {
  const held = () => getOffScreenPages().map(({ topicId, contextId, card }) => ({ topicId, contextId, card }));

  it('files it in the chat window and holds it off screen, not as a card page', async () => {
    deps.holdsNativeView = () => true;
    expect(fileOrderedChatPage({ chatTopicId: PARENT, contextId: 'child', url: 'about:blank' })).toBe(true);
    expect((await sheetsOf(PARENT)).tabs).toMatchObject([{ contextId: 'child', openedBy: 'agent' }]);
    expect(held()).toEqual([{ topicId: PARENT, contextId: 'child', card: undefined }]);
  });

  it('keeps the address the sheet has when the server has none', async () => {
    fileOrderedChatPage({ chatTopicId: CHAT, contextId: CHAT, url: 'https://example.test/a' });
    await sheetsOf(CHAT);
    fileOrderedChatPage({ chatTopicId: CHAT, contextId: CHAT, url: 'about:blank' });
    expect((await sheetsOf(CHAT)).tabs).toMatchObject([{ url: 'https://example.test/a' }]);
  });

  /** @covers NATDEL-07 */
  it('never moves a sheet that has an address: the order mounts it, it does not navigate it', async () => {
    fileOrderedChatPage({ chatTopicId: CHAT, contextId: CHAT, url: 'https://example.test/a' });
    await sheetsOf(CHAT);
    fileOrderedChatPage({ chatTopicId: CHAT, contextId: CHAT, url: 'https://example.test/yesterday' });
    expect((await sheetsOf(CHAT)).tabs).toMatchObject([{ url: 'https://example.test/a' }]);
  });

  it('says so when nothing takes it', () => {
    expect(fileOrderedChatPage({ chatTopicId: 'unknown-chat', contextId: 'unknown-chat', url: 'about:blank' })).toBe(false);
  });
});
