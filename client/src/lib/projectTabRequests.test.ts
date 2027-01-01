/**
 * Showing and closing a project's tab from the column when no window on this
 * page holds it. With one, the window does it: `sidebar-open-files.spec.ts`.
 *
 * @covers SIDEBAR-FILE-01, NEWTAB-ARC-07
 */
import { afterAll, beforeEach, expect, test } from 'bun:test';
import type { Pane } from '../types';

const store = new Map<string, string>();
const page = new EventTarget();
const fakes: Record<string, unknown> = {
  window: page,
  localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
};
const had = Object.fromEntries(Object.keys(fakes).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
for (const [k, value] of Object.entries(fakes)) Object.defineProperty(globalThis, k, { configurable: true, writable: true, value });
const { closeSavedProjectPane, focusProjectPane } = await import('./projectTabRequests');
const { drainProjectPaneFocus, getBrowserTombstones, getViewTombstones, projectPanesLocalKey, viewTombstoneKey } = await import('../state/pane/adapters');
const { __resetProjectSyncForTests, subscribeProjectPanes } = await import('../state/pane/adapters/projectLayoutSync');

afterAll(() => {
  __resetProjectSyncForTests();
  for (const [k, d] of Object.entries(had)) {
    if (d) Object.defineProperty(globalThis, k, d);
    else delete (globalThis as Record<string, unknown>)[k];
  }
});
beforeEach(() => { store.clear(); __resetProjectSyncForTests(); });

const SITE = '/work/site';
const file = (id: string): Pane => ({ id, type: 'file', title: `${id}.md`, filePath: `${SITE}/${id}.md`, preview: false });

test('a tab nobody has on screen waits for its window; one that is there does not', () => {
  expect(focusProjectPane(SITE, 'file:1')).toBe(false);
  expect(drainProjectPaneFocus(SITE)).toEqual(['file:1']);
  const claim = (e: Event) => e.preventDefault();
  page.addEventListener('topics:focus-project-pane', claim);
  expect(focusProjectPane(SITE, 'file:1')).toBe(true);
  expect(drainProjectPaneFocus(SITE)).toEqual([]);
  page.removeEventListener('topics:focus-project-pane', claim);
});

test('closed in the record of its project, alone, and the column is told', () => {
  const key = projectPanesLocalKey(SITE);
  localStorage.setItem(key, JSON.stringify({ nonChatPanes: [file('file:1'), file('file:2')], openChatTopicIds: ['c'], activeChatTopicId: 'c' }));
  let told = 0;
  const stop = subscribeProjectPanes(() => { told += 1; });
  closeSavedProjectPane(SITE, 'file:1');
  stop();
  expect(JSON.parse(store.get(key)!)).toEqual({ nonChatPanes: [file('file:2')], openChatTopicIds: ['c'], activeChatTopicId: 'c' });
  expect(told).toBe(1);
  // The server may still list it: it does not come back when the project opens.
  expect([...getViewTombstones()]).toEqual([viewTombstoneKey(SITE, 'file:1')]);
});

test('a tab that is not in the record leaves it as it is', () => {
  const key = projectPanesLocalKey(SITE);
  const record = JSON.stringify({ nonChatPanes: [file('file:2')], openChatTopicIds: [] });
  localStorage.setItem(key, record);
  closeSavedProjectPane(SITE, 'file:1');
  expect(store.get(key)).toBe(record);
  expect(getViewTombstones().size).toBe(0);
});

test('a page of a project with no window on it leaves the record, and is remembered as closed by its own id', () => {
  const asked: string[] = [];
  const fetchWas = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) => { asked.push(`${init?.method ?? 'GET'} ${url}`); return Promise.resolve(new Response('{}')); }) as typeof fetch;
  try {
    const page = (id: string): Pane => ({ id: `browser:${id}`, type: 'browser', title: '', preview: false });
    store.set(projectPanesLocalKey(SITE), JSON.stringify({ nonChatPanes: [page('one'), page('two')], openChatTopicIds: [] }));
    closeSavedProjectPane(SITE, 'browser:two');
    expect((JSON.parse(store.get(projectPanesLocalKey(SITE))!) as { nonChatPanes: Pane[] }).nonChatPanes.map((p) => p.id)).toEqual(['browser:one']);
    expect([...getBrowserTombstones()]).toEqual(['two']);
    expect([...getViewTombstones()]).toEqual([]);
    expect(asked.some((a) => a.startsWith('DELETE') && a.endsWith('/api/browsers/two'))).toBe(true);
  } finally { globalThis.fetch = fetchWas; }
});
