/**
 * Two devices on one server that refuses a save made on an older version. Driven through the
 * hook: what is lost or comes back is decided between the refusal and the second save.
 *
 * @covers SIDEBAR-CONFLICT-01
 */
import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { createElement } from 'react';
import { mount, type Harness } from '../test/reactHarness';
import { useSidebarState } from './useSidebarState';

type Column = ReturnType<typeof useSidebarState>;
interface Stored { pinnedItems: string[]; expandedNodes: string[] }

const g = globalThis as unknown as Record<string, unknown>;
const KEYS = ['fetch', 'localStorage', 'window'] as const;
const saved: Record<string, unknown> = {};
let server: { value: Stored; seq: number };
let statuses: number[];
let reading: Promise<void> | null;
let readable: boolean;
let mounted: Harness[];

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  jest.useFakeTimers();
  for (const key of KEYS) saved[key] = g[key];
  server = { value: { pinnedItems: ['a', 'c'], expandedNodes: ['one', 'two'] }, seq: 1 };
  statuses = [];
  reading = null;
  readable = true;
  mounted = [];
  const quiet = { addEventListener() {}, removeEventListener() {} } as Record<string, unknown>;
  quiet.self = quiet;
  quiet.top = quiet;
  quiet.location = { protocol: 'http:', host: 'x', origin: 'http://x', href: 'http://x/' };
  g.window = quiet;
  // Each device keeps its own: here neither reads the other's.
  g.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  g.fetch = async (url: string, init?: RequestInit) => {
    if (init?.method !== 'PUT') {
      await reading;
      return readable ? answer(200, { value: server.value, server_seq: server.seq }) : answer(503, {});
    }
    const base = new URL(url, 'http://x').searchParams.get('base');
    const stale = base !== null && Number(base) !== server.seq;
    statuses.push(stale ? 409 : 200);
    if (stale) return answer(409, { error: 'stale_base' });
    server = { value: JSON.parse(String(init.body)), seq: server.seq + 1 };
    return answer(200, { server_seq: server.seq });
  };
});

afterEach(() => {
  for (const h of mounted) h.unmount();
  jest.useRealTimers();
  for (const key of KEYS) if (saved[key] === undefined) delete g[key]; else g[key] = saved[key];
});

async function settle(): Promise<void> { for (let i = 0; i < 60; i++) await Promise.resolve(); }
/** Past the pause before a save. */
async function save(): Promise<void> { jest.advanceTimersByTime(1_100); await settle(); }

async function device(): Promise<() => Column> {
  let column!: Column;
  mounted.push(mount(createElement(function Probe(): null { column = useSidebarState(); return null; })));
  await settle();
  return () => column;
}

test('one pins B while the other, not knowing it, unpins A: B stays and A does not come back', async () => {
  const [one, other] = [await device(), await device()];
  one().togglePin('b');
  await save();
  other().togglePin('a');
  await save();
  expect(statuses).toEqual([200, 409, 200]);
  expect(server.value.pinnedItems).toEqual(['c', 'b']);
  expect(other().pinnedItems).toEqual(['c', 'b']);
  // And a later save of the same device does not bring it back either.
  other().togglePin('d');
  await save();
  expect(server.value.pinnedItems).toEqual(['c', 'b', 'd']);
});

test('a folder closed here stays closed, one opened there stays open', async () => {
  const [one, other] = [await device(), await device()];
  one().toggleNode('three');
  await save();
  other().toggleNode('one');
  await save();
  expect(server.value.expandedNodes).toEqual(['two', 'three']);
});

test('what is changed while the state is read again is kept', async () => {
  const [one, other] = [await device(), await device()];
  one().togglePin('b');
  await save();
  other().togglePin('a');
  let read!: () => void;
  reading = new Promise((done) => { read = done; });
  await save();
  other().togglePin('c');
  await settle();
  read();
  await settle();
  await save();
  expect(server.value.pinnedItems).toEqual(['b']);
  expect(other().pinnedItems).toEqual(['b']);
});

test('a state that cannot be read again is not written over, and the change goes with the next', async () => {
  const [one, other] = [await device(), await device()];
  one().togglePin('b');
  await save();
  readable = false;
  other().togglePin('a');
  await save();
  expect(server.value.pinnedItems).toEqual(['a', 'c', 'b']);
  readable = true;
  other().togglePin('d');
  await save();
  expect(server.value.pinnedItems).toEqual(['c', 'b', 'd']);
});
