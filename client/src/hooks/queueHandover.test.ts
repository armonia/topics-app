/**
 * A hidden phone leaves its queue with the server, under the same key, and
 * keeps the copy until the chat has it.
 * @covers CHAT-QUEUE-12
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueuedTurns } from '../components/Chat/QueuedTurns';
import { ApiError } from '../lib/apiBase';
import { __setQueueStorage, dropStoredTurns, enqueueTurn, getQueue, holdQueue, isHeld, parseQueue, queueKey, waitingTurns } from '../state/chatQueue';
import type { HandoverApi } from '../state/handedOver';
import { __resetServerTurns, noteServerTurn, noteTurnSnapshot } from '../state/serverTurn';
import { settleSteered, steerQueued } from '../state/steering';
import type { ChatRequest } from '../types';
import { handOverQueues, settleHandedOverQueues } from './queueHandover';

const disk = new Map<string, string>();
beforeEach(() => {
  disk.clear();
  __resetServerTurns();
  __setQueueStorage({ getItem: (k) => disk.get(k) ?? null, setItem: (k, v) => { disk.set(k, v); }, removeItem: (k) => { disk.delete(k); } });
});
afterEach(() => __setQueueStorage(null));

let seq = 0;
const session = () => `topic:handover-${++seq}`;

/** A server that keeps what it is handed, and says of it what the test sets. */
function server(over: Partial<HandoverApi> = {}) {
  const posted: ChatRequest[] = [];
  let state = 'pending';
  const api: HandoverApi = {
    handOver: async (data) => { posted.push(data); return { steerId: `idle-${posted.length}`, started: false }; },
    steerStatus: async () => ({ state }),
    ...over,
  };
  return { api, posted, say: (next: string) => { state = next; } };
}

describe('hand over', () => {
  test('the waiting lines go as one message under the first one’s key, and the copy stays', async () => {
    const sk = session();
    const first = enqueueTurn(sk, 'first')!;
    enqueueTurn(sk, 'second');
    const { api, posted } = server();
    await handOverQueues(api, 'w1');
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ sessionKey: sk, clientMessageId: first.id, origin: 'composer' });
    expect(posted[0]!.messages[0]!.content).toContain('first');
    expect(posted[0]!.messages[0]!.content).toContain('second');
    expect(getQueue(sk)).toHaveLength(1);
    expect(getQueue(sk)[0]).toMatchObject({ id: first.id, sent: true, steer: { id: 'idle-1', handedOver: true } });
    // Nothing left for the queue to send by itself.
    expect(waitingTurns(sk)).toEqual([]);
  });

  test('the copy is on disk before the server answers', () => {
    const sk = session();
    enqueueTurn(sk, 'written as the app went away');
    void handOverQueues(server({ handOver: () => new Promise(() => {}) }).api, 'w1');
    expect(parseQueue(disk.get(queueKey(sk)) ?? null)).toMatchObject([{ content: 'written as the app went away', steer: { handedOver: true } }]);
  });

  test('a queue a Stop holds stays on the phone', async () => {
    const sk = session();
    enqueueTurn(sk, 'held');
    holdQueue(sk);
    const { api, posted } = server();
    await handOverQueues(api, 'w1');
    expect(posted).toEqual([]);
    expect(waitingTurns(sk)).toHaveLength(1);
  });

  test('a slash command and what follows it stay', async () => {
    const sk = session();
    enqueueTurn(sk, '/compact');
    enqueueTurn(sk, 'after it');
    const { api, posted } = server();
    await handOverQueues(api, 'w1');
    expect(posted).toEqual([]);
    expect(waitingTurns(sk)).toHaveLength(2);
  });

  test('a request the server refused leaves an ordinary waiting message, under the same key', async () => {
    const sk = session();
    const item = enqueueTurn(sk, 'refused')!;
    await handOverQueues(server({ handOver: async () => { throw new ApiError(409, 'no', { code: 'chat_deleted' }); } }).api, 'w1');
    expect(waitingTurns(sk)).toMatchObject([{ id: item.id, sent: true }]);
  });

  for (const [name, error] of [['the network dropped', new TypeError('Load failed')], ['a gateway answered 502', new ApiError(502, 'Bad Gateway')]] as const) {
    test(`no answer (${name}): it may be on the server, so it cannot be edited or sent twice`, async () => {
      const sk = session();
      const item = enqueueTurn(sk, 'maybe there')!;
      await handOverQueues(server({ handOver: async () => { throw error; } }).api, 'w1');
      expect(waitingTurns(sk)).toEqual([]);
      // Asked by its key, the only name this window has for it.
      const asked: string[] = [];
      const { api, posted } = server({ steerStatus: async (_sk, id) => { asked.push(id); return { state: 'pending' }; } });
      expect(await settleHandedOverQueues(api)).toBe(1);
      expect(asked).toEqual([item.id]);
      expect(posted).toEqual([]);
    });
  }

  test('already stored by the server: nothing is left', async () => {
    const sk = session();
    enqueueTurn(sk, 'twice');
    await handOverQueues(server({ handOver: async () => { throw new ApiError(409, 'taken', { code: 'duplicate_message' }); } }).api, 'w1');
    expect(getQueue(sk)).toEqual([]);
  });
});

describe('not confirmed yet', () => {
  const lost = () => server({ handOver: async () => { throw new TypeError('Load failed'); } }).api;
  const bubble = (sk: string) => renderToStaticMarkup(createElement(QueuedTurns, { turns: getQueue(sk), isMobile: true }));

  test('the phone says «on the server» only once the server has said so', async () => {
    const sk = session();
    enqueueTurn(sk, 'from the pocket');
    await handOverQueues(lost(), 'w1');
    expect(bubble(sk)).toContain('queued-unconfirmed');
    expect(bubble(sk)).not.toContain('queued-handed-over');
    await settleHandedOverQueues(server().api);
    expect(bubble(sk)).toContain('queued-handed-over');
  });

  test('what is written after it is not handed over past it', async () => {
    const sk = session();
    enqueueTurn(sk, 'first');
    await handOverQueues(lost(), 'w1');
    enqueueTurn(sk, 'second');
    const { api, posted } = server();
    await handOverQueues(api, 'w1');
    expect(posted).toEqual([]);
    expect(waitingTurns(sk)).toMatchObject([{ content: 'second' }]);
  });

  test('two unanswered lines are said again oldest first, never the second past the first', async () => {
    const sk = session();
    const first = enqueueTurn(sk, 'first', { model: 'a' })!;
    enqueueTurn(sk, 'second', { model: 'b' });
    await handOverQueues(lost(), 'w1');
    noteTurnSnapshot({ boot: 'b', asOf: 1, open: [] });
    const said: string[] = [];
    await settleHandedOverQueues({
      steerStatus: async () => ({ state: 'unknown' }),
      handOver: async (d) => { said.push(d.clientMessageId!); throw new TypeError('Load failed'); },
    });
    expect(said).toEqual([first.id]);
  });
});

describe('what became of it', () => {
  async function handed(over: Partial<HandoverApi> = {}) {
    const sk = session();
    const item = enqueueTurn(sk, 'from the phone')!;
    const fake = server(over);
    await handOverQueues(fake.api, 'w1');
    return { sk, item, ...fake };
  }

  test('pending keeps the copy, taken drops it', async () => {
    const { sk, api, say } = await handed();
    expect(await settleHandedOverQueues(api)).toBe(1);
    expect(getQueue(sk)).toHaveLength(1);
    say('taken');
    expect(await settleHandedOverQueues(api)).toBe(0);
    expect(getQueue(sk)).toEqual([]);
  });

  test('the row read in the history drops the copy', async () => {
    const { sk, item } = await handed();
    expect(dropStoredTurns(sk, [{ role: 'user', clientMessageId: item.id }])).toBe(1);
    expect(getQueue(sk)).toEqual([]);
  });

  test('a Stop on another device: it is back on the phone, held', async () => {
    const { sk, api, say } = await handed();
    say('held');
    const drained: string[] = [];
    await settleHandedOverQueues(api, (s) => drained.push(s));
    expect(waitingTurns(sk)).toHaveLength(1);
    expect(isHeld(sk)).toBe(true);
    expect(drained).toContain(sk);
  });

  test('«send now» on a second line: the handed one joins the turn first', async () => {
    const { sk, item, api } = await handed();
    const second = enqueueTurn(sk, 'written after')!;
    const steered: string[] = [];
    await steerQueued(sk, 'w1', { ...api, steer: async (d) => { steered.push(d.clientMessageId!); return { steerId: `steer-${steered.length}` }; } });
    expect(steered).toEqual([item.id, second.id]);
    expect(getQueue(sk).map((i) => i.steer)).toEqual([{ id: 'steer-1' }, { id: 'steer-2' }]);
  });

  test('«send now» that cannot move the handed one sends nothing past it', async () => {
    const { sk, api } = await handed();
    enqueueTurn(sk, 'written after');
    const steered: string[] = [];
    await steerQueued(sk, 'w1', { ...api, steer: async (d) => { steered.push(d.clientMessageId!); throw new TypeError('Load failed'); } });
    expect(steered).toHaveLength(1);
    expect(waitingTurns(sk)).toMatchObject([{ content: 'written after' }]);
  });

  const forgot = { steerStatus: async () => { throw new ApiError(404, 'unknown steer id'); } };

  test('a server that restarted is told again, under the same key', async () => {
    const { sk, item, api, posted } = await handed(forgot);
    noteTurnSnapshot({ boot: 'b2', asOf: 1, open: [] });
    expect(await settleSteered(sk, { ...api, steer: async () => ({ steerId: null }) })).toBe(1);
    expect(posted.map((p) => p.clientMessageId)).toEqual([item.id, item.id]);
    expect(getQueue(sk)[0]!.steer).toEqual({ id: 'idle-2', handedOver: true });
  });

  test('reopened and the server forgot: nothing is sent before the turns are heard, and a Stop holds it', async () => {
    const { sk, api, posted } = await handed(forgot);
    expect(await settleHandedOverQueues(api)).toBe(1);
    expect(posted).toHaveLength(1);
    noteTurnSnapshot({ boot: 'b', asOf: 9, open: [], stopped: [{ sessionKey: sk, boot: 'b', asOf: 9, turnId: 4, open: false, lastStop: 4 }] });
    await settleHandedOverQueues(api);
    expect(posted).toHaveLength(1);
    expect(waitingTurns(sk)).toHaveLength(1);
    expect(isHeld(sk)).toBe(true);
  });

  test('a Stop heard while it is on the server is written down, and a relaunch does not send it', async () => {
    const { sk, api, posted } = await handed(forgot);
    noteServerTurn(sk, { boot: 'b', asOf: 5, turnId: 3, open: false, stopped: true });
    expect(isHeld(sk)).toBe(true);
    // Relaunched, and the server restarted: only the disk remembers the Stop.
    __resetServerTurns();
    noteTurnSnapshot({ boot: 'b2', asOf: 1, open: [] });
    await settleHandedOverQueues(api);
    expect(posted).toHaveLength(1);
    expect(waitingTurns(sk)).toHaveLength(1);
  });
});
