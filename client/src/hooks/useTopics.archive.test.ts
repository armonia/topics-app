/**
 * The window holds a sample of the archive, and the rest only while somebody
 * searches it or names it.
 * @covers ARCHIVE-BOOT-01 TOPIC-PURGE-01
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount, type Harness } from '../test/reactHarness';
import { topicsApi } from '../lib/api';
import type { Topic } from '../types';
import { __resetTopicNeeds, topicsOfPanes, useArchive, useNeedTopics, type ArchiveWait } from '../state/topicNeeds';
import { sweepArchive } from './topicBuckets';
import { useTopics } from './useTopics';

type Answer = Awaited<ReturnType<typeof topicsApi.getAll>>;
const KEEP_MS = 30;
const real = { ...topicsApi };
const g = globalThis as unknown as Record<string, unknown>;
const foundWindow = g.window;
const mounted: Harness[] = [];

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const chat = (n: number, over: Partial<Topic> = {}): Topic =>
  ({ id: id(n), name: `Chat ${n}`, sessionKey: `topic:${n}`, archived: false, updatedAt: `2027-01-01T00:00:${String(n).padStart(2, '0')}.000Z`, ...over }) as Topic;
const closed = (n: number, over: Partial<Topic> = {}) => chat(n, { archived: true, ...over });
const answer = (...topics: Topic[]) => ({ topics: Object.fromEntries(topics.map((t) => [t.id, t])) }) as unknown as Answer;
const wait = (ms = 0) => new Promise((resolve) => { setTimeout(resolve, ms); });
const settle = async () => { for (let i = 0; i < 6; i++) await wait(); };

let asked: string[] = [];
let archive: () => Promise<Answer>;
let named: (names: readonly string[]) => Promise<Record<string, Topic>>;
const among = (...topics: Topic[]) => async (names: readonly string[]) =>
  answer(...topics.filter((t) => names.includes(t.id) || names.includes(t.sessionKey))).topics;

beforeEach(() => {
  __resetTopicNeeds(KEEP_MS);
  asked = [];
  // The sample is asked in an idle moment: here it is always one.
  g.window = { ...(foundWindow as object | undefined), requestIdleCallback: (fn: () => void) => { fn(); return 0; } };
  archive = async () => answer(closed(1), closed(2), closed(3));
  named = among();
  topicsApi.getAll = async () => { asked.push('live'); return answer(chat(9)); };
  topicsApi.getArchived = () => { asked.push('archive'); return archive(); };
  topicsApi.getArchiveSample = async () => { asked.push('sample'); return { ...answer(closed(3)), part: true }; };
  topicsApi.getNamed = (names) => { asked.push(`names ${names.join(' ')}`); return named(names); };
});
afterEach(() => {
  for (const h of mounted.splice(0)) h.unmount();
  __resetTopicNeeds();
  Object.assign(topicsApi, real);
});
afterAll(() => { if (foundWindow === undefined) delete g.window; else g.window = foundWindow; });

const show = (use: () => void): Harness => {
  const h = mount(createElement(function Probe(): null { use(); return null; }));
  mounted.push(h);
  return h;
};
const close = (h: Harness) => { mounted.splice(mounted.indexOf(h), 1); h.unmount(); };

async function start() {
  const now: { api: ReturnType<typeof useTopics> } = { api: null as never };
  show(() => { now.api = useTopics(); });
  await settle();
  return { api: () => now.api, ids: () => Object.keys(now.api.topics).sort() };
}

describe('the archive in memory', () => {
  test('a window that searches nothing asks for the sample and never for the archive', async () => {
    const { ids } = await start();
    expect(asked).toEqual(['live', 'sample']);
    expect(ids()).toEqual([id(3), id(9)]);
  });

  test('a search brings it in, and it goes a while after the last search closes', async () => {
    archive = async () => answer(...Array.from({ length: 8 }, (_, n) => closed(n + 1)));
    const { ids } = await start();
    const search = show(() => { useArchive(true); });
    await settle();
    expect(ids()).toHaveLength(9);
    close(search);
    await settle();
    // The next search within that while finds it there, and holds it.
    const again = show(() => { useArchive(true); });
    await wait(KEEP_MS * 2);
    expect(ids()).toContain(id(1));
    expect(asked.filter((a) => a === 'archive')).toHaveLength(1);
    close(again);
    await wait(KEEP_MS * 2);
    await settle();
    expect(ids()).toEqual([5, 6, 7, 8, 9].map(id));
  });

  test('what goes is what neither the sample nor anybody on screen holds', async () => {
    archive = async () => answer(...Array.from({ length: 8 }, (_, n) => closed(n + 10)));
    named = among(closed(10));
    const { ids } = await start();
    show(() => { useNeedTopics([id(10)]); });
    const search = show(() => { useArchive(true); });
    await settle();
    expect(ids()).toHaveLength(9);
    close(search);
    await wait(KEEP_MS * 2);
    await settle();
    expect(ids()).toEqual([id(9), id(10), id(14), id(15), id(16), id(17)].sort());
    // It stayed: dropped and asked again, its tab would blink.
    expect(asked.filter((a) => a.startsWith('names'))).toHaveLength(1);
  });

  test('while it travels the search is waiting, says so after a moment, and a failure is not an answer', async () => {
    await start();
    archive = () => Promise.reject(new Error('the server is away'));
    const seen: ArchiveWait[] = [];
    const error = console.error;
    console.error = () => {};
    try {
      const h = show(() => { seen.push(useArchive(true)); });
      await settle();
      h.rerender();
      expect(seen.at(-1)).toEqual({ pending: true, slow: false });
      await wait(350);
      h.rerender();
      expect(seen.at(-1)).toEqual({ pending: true, slow: true });
    } finally { console.error = error; }
  });

  test('the sweep keeps every folder, and of each the latest a person opened', () => {
    const all = [
      closed(1, { projectPath: '/q', subagentOf: 'topic:x' }),
      ...Array.from({ length: 6 }, (_, n) => closed(n + 2, { projectPath: '/p' })),
      closed(8, { projectPath: '/p', subagentOf: 'topic:x' }),
      closed(9, { projectPath: '/p', subagentOf: 'topic:x' }),
    ];
    const swept = sweepArchive({ live: {}, archived: answer(...all).topics }, new Set(['topic:2']));
    // 8 and 3 go: an agent's that is not the folder's latest, and the fifth of a person.
    expect(Object.keys(swept.archived).sort()).toEqual([1, 2, 4, 5, 6, 7, 9].map(id));
  });
});

describe('a chat named by an open tab', () => {
  const tab = (...panes: string[]) => show(() => { useNeedTopics(topicsOfPanes(panes)); });

  test('closed elsewhere, it arrives closed: its tab and its browser are told', async () => {
    named = among(closed(5), closed(6), closed(7));
    const { api } = await start();
    tab(id(5), `chat:${id(6)}`, `browser:${id(7)}`, 'terminal:x', `browser:${'t'.repeat(8)}`);
    await settle();
    expect([5, 6, 7].map((n) => api().topics[id(n)]?.archived)).toEqual([true, true, true]);
    expect(asked.at(-1)).toBe(`names ${id(5)} ${id(6)} ${id(7)}`);
  });

  test('an answer that fails or is late says nothing about it, and it is asked again', async () => {
    let reply: (found: Record<string, Topic>) => void = () => {};
    named = () => new Promise((resolve) => { reply = resolve; });
    const { api } = await start();
    tab(id(5));
    await settle();
    expect(api().topics[id(5)]).toBeUndefined();
    reply(answer(chat(5)).topics);
    await settle();
    expect(api().topics[id(5)]?.archived).toBe(false);

    const warn = console.warn;
    console.warn = () => {};
    try {
      named = () => Promise.reject(new Error('the server is away'));
      tab(id(6));
      await settle();
      expect(api().topics[id(6)]).toBeUndefined();
    } finally { console.warn = warn; }
    named = among(chat(6));
    await api().loadTopics();
    await settle();
    expect(api().topics[id(6)]?.archived).toBe(false);
  });

  test('one this window is reopening is not closed by an answer read before', async () => {
    let reply: (found: Record<string, Topic>) => void = () => {};
    named = () => new Promise((resolve) => { reply = resolve; });
    topicsApi.get = async () => closed(5);
    let reopened: (t: Topic) => void = () => {};
    topicsApi.archive = () => new Promise((resolve) => { reopened = resolve; });
    const { api } = await start();
    tab(id(5));
    await settle();
    const opening = api().ensureTopic(id(5), { reopen: true });
    await settle();
    reply(answer(closed(5)).topics);
    await settle();
    expect(api().topics[id(5)]).toBeUndefined();
    reopened(chat(5));
    await opening;
    await settle();
    expect(api().topics[id(5)]?.archived).toBe(false);
  });

  test('the coordinator is closed by design: opening it never unarchives it', async () => {
    let archiveCalls = 0;
    topicsApi.get = async () => closed(5, { isGlobalOrchestrator: true });
    topicsApi.archive = async () => { archiveCalls++; return chat(5); };
    const { api } = await start();
    await api().ensureTopic(id(5), { reopen: true });
    expect(archiveCalls).toBe(0);
  });
});

describe('news of a closed chat', () => {
  test('one this window does not hold is not taken in; one it holds live moves over, and back', async () => {
    const { api, ids } = await start();
    api().applyTopicFromWS(closed(5));
    await settle();
    expect(ids()).not.toContain(id(5));
    api().applyTopicFromWS(closed(9));
    await settle();
    expect(api().topics[id(9)]?.archived).toBe(true);
    api().applyTopicFromWS(chat(3));
    await settle();
    expect(api().topics[id(3)]?.archived).toBe(false);
  });
});
