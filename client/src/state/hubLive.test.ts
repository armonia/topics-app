/**
 * @covers HUBBR-03, HUBBR-04
 *
 * The client keeps the hub's live data as the socket delivers it, seeds it
 * once from `/api/hub-live`, and never lets an older reading overwrite a newer
 * one (the seed can land after the first frame).
 */
import { afterEach, describe, expect, it } from 'bun:test';

import { dispatchLifecycle } from '../lib/wsFrameBus';
import {
  _adoptForTests, _everReadForTests, _readForTests, _resetForTests, _seedForTests, _setSnapshotFetchForTests, _subscribeForTests, hubFetch, refreshHubLive,
} from './hubLive';

afterEach(() => {
  _resetForTests();
  _setSnapshotFetchForTests(null);
});

describe('HUBBR-03: hub live data in the client', () => {
  it('adopts a frame per topic', () => {
    _adoptForTests({ type: 'hub:live', topic: 'pace', data: [{ pct: 40 }], at: 10 });
    _adoptForTests({ type: 'hub:live', topic: 'mac', error: 'hub down', at: 11 });
    expect(_readForTests()).toEqual({ pace: { data: [{ pct: 40 }], at: 10 }, mac: { error: 'hub down', at: 11 } });
  });

  it('ignores other frames and unknown topics', () => {
    _adoptForTests({ type: 'provider:usage', topic: 'pace', data: 1, at: 1 });
    _adoptForTests({ type: 'hub:live', topic: 'board', data: 1, at: 1 });
    _adoptForTests({ type: 'hub:live', topic: 'pace', data: 1 });
    expect(_readForTests()).toEqual({});
  });

  it('an older reading never replaces a newer one', () => {
    _adoptForTests({ type: 'hub:live', topic: 'pace', data: 'new', at: 20 });
    _adoptForTests({ type: 'hub:live', topic: 'pace', data: 'old', at: 10 });
    expect(_readForTests().pace).toEqual({ data: 'new', at: 20 });
  });

  it('seeds from the snapshot endpoint', async () => {
    const asked: string[] = [];
    await _seedForTests(async (path) => {
      asked.push(path);
      return new Response(JSON.stringify({ services: { data: [{ label: 'x' }], at: 3 } }));
    });
    expect(asked).toEqual(['/api/hub-live']);
    expect(_readForTests()).toEqual({ services: { data: [{ label: 'x' }], at: 3 } });
  });

  it('a failed seed leaves the state empty instead of inventing one', async () => {
    await _seedForTests(async () => new Response('{}', { status: 503 }));
    await _seedForTests(async () => { throw new Error('offline'); });
    expect(_readForTests()).toEqual({});
  });

  it('knows the System topics too', () => {
    for (const topic of ['attesa', 'alerts', 'gates', 'automations', 'projects']) {
      _adoptForTests({ type: 'hub:live', topic, data: { n: 1 }, at: 1 });
    }
    expect(Object.keys(_readForTests()).sort()).toEqual(['alerts', 'attesa', 'automations', 'gates', 'projects']);
  });

  it('remembers that the hub was read once, even after it goes down', () => {
    expect(_everReadForTests()).toBe(false);
    _adoptForTests({ type: 'hub:live', topic: 'mac', error: 'hub down', at: 1 });
    expect(_everReadForTests()).toBe(false);
    _adoptForTests({ type: 'hub:live', topic: 'mac', data: { cpu: 1 }, at: 2 });
    _adoptForTests({ type: 'hub:live', topic: 'mac', error: 'hub down', at: 3 });
    expect(_everReadForTests()).toBe(true);
    expect(_readForTests().mac).toEqual({ error: 'hub down', at: 3 });
  });

  it('reads the snapshot again on a socket RE-open and after a write, so a missed push is not a stale list', async () => {
    let asks = 0;
    let list = ['a', 'b'];
    _setSnapshotFetchForTests(async () => {
      asks++;
      return new Response(JSON.stringify({ attesa: { data: { items: list }, at: asks } })); // allow-italian: hub topic name
    });
    // The first open of the page is not a reconnect: nothing re-reads.
    dispatchLifecycle('open');
    const off = _subscribeForTests(() => {});
    await new Promise((r) => setTimeout(r, 0));
    const afterBoot = asks;
    list = ['b'];
    dispatchLifecycle('close');
    dispatchLifecycle('open');
    await new Promise((r) => setTimeout(r, 0));
    expect(asks).toBe(afterBoot + 1);
    expect(_readForTests().attesa?.data).toEqual({ items: ['b'] }); // allow-italian: hub topic name
    list = [];
    await refreshHubLive();
    expect(_readForTests().attesa?.data).toEqual({ items: [] }); // allow-italian: hub topic name
    off();
  });
});

describe('HUBBR-04: a silent hub is not asked', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  /** The bridge, counted: whatever reaches it is a request the page made to the hub. */
  function bridge(): string[] {
    const asked: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      return new Response('{"ok":true}');
    }) as typeof fetch;
    return asked;
  }

  it('the first frame of a hub that went down drops every topic at once', () => {
    for (const topic of ['pace', 'automations', 'pc']) _adoptForTests({ type: 'hub:live', topic, data: {}, at: 1 });
    _adoptForTests({ type: 'hub:live', topic: 'pace', error: 'hub down', down: true, at: 2 });
    expect(Object.values(_readForTests()).some((e) => e?.data !== undefined)).toBe(false);
  });

  it('one unreadable topic leaves the others as they are', () => {
    _adoptForTests({ type: 'hub:live', topic: 'mac', data: { cpu: 1 }, at: 1 });
    _adoptForTests({ type: 'hub:live', topic: 'pace', error: 'hub answered 500', at: 2 });
    expect(_readForTests().mac?.data).toEqual({ cpu: 1 });
  });

  it('down: the reads fail without a request, after asking Topics once whether the hub is back', async () => {
    const asked = bridge();
    let snapshots = 0;
    _setSnapshotFetchForTests(async () => { snapshots++; return new Response(JSON.stringify({ pace: { error: 'hub down', at: 5 } })); });
    _adoptForTests({ type: 'hub:live', topic: 'pace', error: 'hub down', down: true, at: 5 });
    const answers = await Promise.all([hubFetch('/api/hub/board'), hubFetch('/api/hub/hub-config')]);
    expect(answers.map((r) => r.ok)).toEqual([false, false]);
    expect(asked).toEqual([]);
    expect(snapshots).toBe(1);
  });

  it('back up: the same read asks the hub, with no reload', async () => {
    const asked = bridge();
    _setSnapshotFetchForTests(async () => new Response(JSON.stringify({ pace: { data: [], at: 6 } })));
    _adoptForTests({ type: 'hub:live', topic: 'pace', error: 'hub down', down: true, at: 5 });
    expect((await hubFetch('/api/hub/board')).ok).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it('nothing known yet: the read asks', async () => {
    const asked = bridge();
    await hubFetch('/api/hub/hub-config');
    expect(asked).toHaveLength(1);
  });
});
