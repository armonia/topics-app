/**
 * What an idle window costs the server: the streaming snapshot has no clock, the waits are read once for every screen
 * that shows them, and a chat reads its live work only for a frame that is about it.
 *
 * @covers FEEDCOST-04
 * @covers FEEDCOST-05
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createStreamingRefresh, BUSY_FOLLOW_MS, EVENT_SETTLE_MS, REOPEN_SECOND_MS } from './streamingRefresh';
import { watchWaits } from './serverWaits';
import { concernsMailWaits, MAIL_WAITS_PATH, MAIL_WAIT_FRAMES, waitsOfOwner, type MailWaitView } from './mailWaits';
import { concernsChat, scriptsKey } from './liveWork';
import type { LiveWorkRow } from '../../../shared/live-work';

const drain = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };

function manualTimers() {
  let next = 0;
  const armed = new Map<number, { ms: number; cb: () => void }>();
  return {
    set: (cb: () => void, ms: number) => { armed.set(++next, { ms, cb }); return next; },
    clear: (h: unknown) => { armed.delete(h as number); },
    waiting: () => [...armed.values()].map((t) => t.ms).sort((a, b) => a - b),
    async fire(ms: number) {
      for (const [id, t] of [...armed]) if (t.ms === ms) { armed.delete(id); t.cb(); }
      await drain();
    },
  };
}

describe('the streaming snapshot', () => {
  test('an idle window arms no timer after its first read', async () => {
    const timers = manualTimers();
    let reads = 0;
    const refresh = createStreamingRefresh(async () => { reads++; return false; }, timers);
    await drain();
    expect(reads).toBe(1);
    expect(timers.waiting()).toEqual([]);

    refresh.changed();
    refresh.changed();
    await timers.fire(EVENT_SETTLE_MS);
    expect(reads).toBe(2);
    expect(timers.waiting()).toEqual([]);
    refresh.stop();
  });

  test('something at work keeps one follow-up armed, until a read finds nothing', async () => {
    const timers = manualTimers();
    let busy = true;
    let reads = 0;
    const refresh = createStreamingRefresh(async () => { reads++; return busy; }, timers);
    await drain();
    expect(timers.waiting()).toEqual([BUSY_FOLLOW_MS]);
    busy = false;
    await timers.fire(BUSY_FOLLOW_MS);
    expect(reads).toBe(2);
    expect(timers.waiting()).toEqual([]);
    refresh.stop();
  });

  // A turn taken for over can be lit again by one of its own lines, which is no frame of the list: with no round armed,
  // a lost end would leave its Stop on for good.
  test('a turn lit with no frame of the list keeps one follow-up armed', async () => {
    const timers = manualTimers();
    let lit = false;
    let reads = 0;
    const refresh = createStreamingRefresh(async () => { reads++; return lit; }, timers);
    await drain();
    refresh.lit(() => lit);
    expect(timers.waiting()).toEqual([]);

    lit = true;
    refresh.lit(() => lit);
    refresh.lit(() => lit);
    expect(timers.waiting()).toEqual([BUSY_FOLLOW_MS]);
    expect(reads).toBe(1);
    lit = false;
    await timers.fire(BUSY_FOLLOW_MS);
    expect(reads).toBe(2);
    expect(timers.waiting()).toEqual([]);

    refresh.stop();
    refresh.lit(() => true);
    expect(timers.waiting()).toEqual([]);
  });

  test('a socket that came back is read at once and once more', async () => {
    const timers = manualTimers();
    let reads = 0;
    const refresh = createStreamingRefresh(async () => { reads++; return false; }, timers);
    await drain();
    refresh.reopened();
    await timers.fire(EVENT_SETTLE_MS);
    await timers.fire(REOPEN_SECOND_MS);
    expect(reads).toBe(3);
    refresh.stop();
  });
});

describe('the waits for a mail', () => {
  const REAL_FETCH = globalThis.fetch;
  afterEach(() => { globalThis.fetch = REAL_FETCH; });

  const wait = (over: Partial<MailWaitView>) => ({ id: 'w1', ownerKind: 'card', ownerId: 'c1', ...over }) as MailWaitView;

  test('twenty screens ask the server once', async () => {
    let reads = 0;
    globalThis.fetch = (async () => {
      reads++;
      return new Response(JSON.stringify({ waits: [wait({})] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
    let told = 0;
    const leave = Array.from({ length: 20 }, () => watchWaits(MAIL_WAITS_PATH, MAIL_WAIT_FRAMES, () => { told++; }, concernsMailWaits));
    await new Promise((r) => setTimeout(r, 400));
    await drain();
    for (const off of leave) off();
    expect(reads).toBe(1);
    expect(told).toBe(20);
  });

  test('a card that owns no wait is not a reason to read, and each owner keeps its rows', () => {
    const waits = [wait({}), wait({ id: 'w2', ownerKind: 'chat', ownerId: 't1' })];
    expect(concernsMailWaits({ type: 'task:updated', task: { id: 'other' } }, waits)).toBe(false);
    expect(concernsMailWaits({ type: 'task:updated', task: { id: 'c1' } }, waits)).toBe(true);
    expect(concernsMailWaits({ type: 'mail-wait:changed' }, [])).toBe(true);
    expect(waitsOfOwner(waits, { kind: 'chat', id: 't1' }).map((w) => w.id)).toEqual(['w2']);
    expect(waitsOfOwner(waits)).toBe(waits);
  });
});

describe('the live work of a chat', () => {
  const agent = (over: object = {}) => ({ kind: 'agent', id: 'child', runtime: 'topics', state: 'running', ...over }) as unknown as LiveWorkRow;

  test('another chat moving is not a reason to read', () => {
    for (const type of ['stream:start', 'stream:end', 'background:changed']) {
      expect(concernsChat({ type, topicId: 'other' }, 't1', [])).toBe(false);
      expect(concernsChat({ type, topicId: 't1' }, 't1', [])).toBe(true);
    }
    expect(concernsChat({ type: 'stream:end', topicId: 'child' }, 't1', [agent()])).toBe(true);
    expect(concernsChat({ type: 'stream:end' }, 't1', [])).toBe(true);
    expect(concernsChat({ type: 'terminal:sessions' }, 't1', [agent()])).toBe(false);
    expect(concernsChat({ type: 'terminal:sessions' }, 't1', [agent({ runtime: 'cli' })])).toBe(true);
  });

  test('a process of another chat leaves the key as it was', () => {
    const mine = { processId: 'a', status: 'running', topicId: 't1' };
    const theirs = { processId: 'b', status: 'running', topicId: 't2' };
    const before = scriptsKey([mine, theirs], 't1', []);
    expect(scriptsKey([mine, { ...theirs, status: 'done' }], 't1', [])).toBe(before);
    expect(scriptsKey([{ ...mine, status: 'done' }, theirs], 't1', [])).not.toBe(before);
    expect(scriptsKey(undefined, 't1', [])).toBeNull();
  });
});
