/**
 * The global feed is revalidated, not re-downloaded.
 *
 * Every open window re-reads `GET /api/all-boards/tasks` (~155 KB) on task
 * events, reconnects and returns to view, up to 70 times an hour (server log
 * 13-14/10). A network
 * read now sends the last ETag back and, on 304, hands out the rows it already
 * holds: the same array, so the store's diff stops at the first identity check.
 *
 * @covers KANBAN-98
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { __resetFeedRevalidation, boardApi, type BoardTask } from './board';

const realFetch = globalThis.fetch;
let sent: { url: string; ifNoneMatch: string | null }[] = [];
let queue: Response[] = [];

function feed(tag: string, texts: string[]): Response {
  const tasks = texts.map((text, i) => ({ id: `t${i}`, text }));
  return new Response(JSON.stringify({ tasks }), { status: 200, headers: { ETag: tag, 'Content-Type': 'application/json' } });
}

beforeEach(() => {
  __resetFeedRevalidation();
  sent = [];
  queue = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push({ url: String(input), ifNoneMatch: headers.get('If-None-Match') });
    const next = queue.shift();
    if (!next) throw new Error('no reply queued');
    return next;
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('boardApi.listAll revalidation', () => {
  test('a 304 hands back the very rows of the last 200', async () => {
    queue.push(feed('"a1"', ['one', 'two']));
    const first = await boardApi.listAll();
    expect(sent[0]!.ifNoneMatch).toBeNull();

    queue.push(new Response(null, { status: 304, headers: { ETag: '"a1"' } }));
    const second = await boardApi.listAll();
    expect(sent[1]!.ifNoneMatch).toBe('"a1"');
    expect(second).toBe(first as BoardTask[]);
  });

  test('a changed feed replaces the held rows and their ETag', async () => {
    queue.push(feed('"a1"', ['one']));
    await boardApi.listAll();
    queue.push(feed('"b2"', ['one', 'new card']));
    const changed = await boardApi.listAll();
    expect(changed.map((t) => t.text)).toEqual(['one', 'new card']);

    queue.push(new Response(null, { status: 304, headers: { ETag: '"b2"' } }));
    await boardApi.listAll();
    expect(sent[2]!.ifNoneMatch).toBe('"b2"');
  });

  test('a boot read seeds the ETag, so the first re-read after a boot is a 304', async () => {
    queue.push(feed('"a1"', ['one']));
    const boot = await boardApi.listAll(undefined, { ttlMs: 2000 });
    expect(sent[0]!.ifNoneMatch).toBeNull();

    queue.push(new Response(null, { status: 304, headers: { ETag: '"a1"' } }));
    expect(await boardApi.listAll()).toBe(boot);
    expect(sent[1]!.ifNoneMatch).toBe('"a1"');
  });

  test('a boot read never sends the ETag: the coalescer shares its request with other callers', async () => {
    queue.push(feed('"a1"', ['one']));
    await boardApi.listAll();
    queue.push(feed('"b2"', ['one', 'two']));
    const boot = await boardApi.listAll(undefined, { ttlMs: 2000 });
    expect(sent[1]!.ifNoneMatch).toBeNull();
    expect(boot.map((t) => t.text)).toEqual(['one', 'two']);
  });

  test('filtered reads never revalidate', async () => {
    queue.push(feed('"a1"', ['one']));
    await boardApi.listAll();
    queue.push(feed('"a1"', ['one']));
    await boardApi.listAll('todo');
    expect(sent[1]!.url).toContain('?status=todo');
    expect(sent[1]!.ifNoneMatch).toBeNull();
  });

  test('a failed read keeps throwing, and the next read still revalidates', async () => {
    queue.push(feed('"a1"', ['one']));
    const held = await boardApi.listAll();
    queue.push(new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));
    await expect(boardApi.listAll()).rejects.toThrow('boom');
    queue.push(new Response(null, { status: 304, headers: { ETag: '"a1"' } }));
    expect(await boardApi.listAll()).toBe(held);
  });
});

/** @covers FEEDCOST-06 */
describe('a list is read a page at a time', () => {
  function page(tag: string, ids: string[], next: number | null, headEnd?: number): Response {
    const body = { tasks: ids.map((id) => ({ id })), doneTotal: 9, next, ...(headEnd === undefined ? {} : { headEnd }) };
    return new Response(JSON.stringify(body), { status: 200, headers: { ETag: tag } });
  }
  const unchanged = () => new Response(null, { status: 304 });
  const offsets = () => sent.map((s) => Number(new URL(s.url, 'http://x').searchParams.get('from')));

  test('every page of the feed is followed, each revalidated on its own, and only a changed one is replaced', async () => {
    queue.push(page('"p0"', ['a'], 1), page('"p1"', ['b'], null));
    const first = await boardApi.listAll();
    expect(first.map((t) => t.id)).toEqual(['a', 'b']);
    queue.push(unchanged(), unchanged());
    expect(await boardApi.listAll()).toBe(first);
    queue.push(unchanged(), page('"p2"', ['b', 'c'], null));
    expect((await boardApi.listAll()).map((t) => t.id)).toEqual(['a', 'b', 'c']);
    expect(offsets()).toEqual([0, 1, 0, 1, 0, 1]);
    expect(sent.slice(2, 4).map((s) => s.ifNoneMatch)).toEqual(['"p0"', '"p1"']);
  });

  test('a board stops at its head, and reads the older pages it is asked for', async () => {
    queue.push(page('"p0"', ['open'], 1, 2), page('"p1"', ['d1'], 2, 2));
    const head = await boardApi.listPage('shop', { doneLimit: 120 });
    expect(head).toEqual({ tasks: [{ id: 'open' }, { id: 'd1' }] as BoardTask[], doneTotal: 9 });
    expect(offsets()).toEqual([0, 1]);

    queue.push(unchanged(), unchanged(), page('"o0"', ['d2'], 3, 2));
    expect((await boardApi.listPage('shop', { doneLimit: 120, olderPages: 1 })).tasks.map((t) => t.id)).toEqual(['open', 'd1', 'd2']);
    queue.push(unchanged(), unchanged(), unchanged(), page('"o1"', ['d3'], null, 2));
    expect((await boardApi.listPage('shop', { doneLimit: 120, olderPages: Infinity })).tasks.map((t) => t.id)).toEqual(['open', 'd1', 'd2', 'd3']);
    expect(offsets().slice(-4)).toEqual([0, 1, 2, 3]);
  });
});
