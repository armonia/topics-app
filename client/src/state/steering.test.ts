/** «Send now» hands the queue to the running turn instead of stopping it. */
import { beforeEach, describe, expect, test } from 'bun:test';
import { ApiError } from '../lib/apiBase';
import { __setQueueStorage, clearQueue, enqueueTurn, getQueue, waitingTurns } from './chatQueue';
import { settleSteered, settleUntilBack, steerQueued, type SteerApi } from './steering';

const SK = 'topic:steering';

function fake(over: Partial<SteerApi> = {}) {
  const posted: Parameters<SteerApi['steer']>[0][] = [];
  const api: SteerApi = {
    steer: async (data) => { posted.push(data); return { steerId: 's1' }; },
    steerStatus: async () => ({ state: 'pending' }),
    ...over,
  };
  return { api, posted };
}

beforeEach(() => __setQueueStorage(null));

// @covers CHAT-QUEUE-11
describe('steering the queue into the running turn', () => {
  test('posts under the queue key, keeps the line until the turn reads it', async () => {
    const item = enqueueTurn(SK, 'use port 2222')!;
    const { api, posted } = fake();
    await steerQueued(SK, 'window', api);
    expect(posted.map((p) => [p.clientMessageId, p.messages[0]!.content])).toEqual([[item.id, 'use port 2222']]);
    expect(getQueue(SK).map((i) => [i.id, i.steer?.id])).toEqual([[item.id, 's1']]);
    expect(waitingTurns(SK)).toHaveLength(0);

    // What the turn holds is neither thrown away nor posted again.
    clearQueue(SK);
    await steerQueued(SK, 'window', api);
    expect(getQueue(SK)).toHaveLength(1);
    expect(posted).toHaveLength(1);

    expect(await settleSteered(SK, api)).toBe(1);
    expect(await settleSteered(SK, fake({ steerStatus: async () => ({ state: 'taken', messageId: 'm1' }) }).api)).toBe(0);
    expect(getQueue(SK)).toHaveLength(0);
  });

  test('a refused post leaves the message waiting', async () => {
    enqueueTurn(SK, 'use port 2222');
    await steerQueued(SK, 'window', fake({ steer: async () => { throw new ApiError(409, 'stream_in_flight'); } }).api);
    expect(waitingTurns(SK).map((i) => i.content)).toEqual(['use port 2222']);
  });

  test('given back held: it waits to be sent again under the same key', async () => {
    const item = enqueueTurn(SK, 'use port 2222')!;
    await steerQueued(SK, 'window', fake().api);
    await settleSteered(SK, fake({ steerStatus: async () => ({ state: 'held' }) }).api);
    expect(waitingTurns(SK).map((i) => i.id)).toEqual([item.id]);
  });

  test('a slash command is not handed to the turn: it keeps waiting', async () => {
    enqueueTurn(SK, '/compact');
    const { api, posted } = fake();
    await steerQueued(SK, 'window', api);
    expect(posted).toHaveLength(0);
    expect(waitingTurns(SK).map((i) => i.content)).toEqual(['/compact']);
  });

  test('a command behind other words is not handed over with them', async () => {
    enqueueTurn(SK, 'use port 2222');
    enqueueTurn(SK, '/compact');
    const { api, posted } = fake();
    await steerQueued(SK, 'window', api);
    expect(posted.map((p) => p.messages[0]!.content)).toEqual(['use port 2222']);
    expect(waitingTurns(SK).map((i) => i.content)).toEqual(['/compact']);
  });

  test('after a stop, waits for a command slow to die until the message is given back', async () => {
    const item = enqueueTurn(SK, 'use port 2222')!;
    await steerQueued(SK, 'window', fake().api);
    let asked = 0;
    // Still pending for longer than the old six tries, then held.
    await settleUntilBack(SK, fake({ steerStatus: async () => ({ state: ++asked > 12 ? 'held' : 'pending' }) }).api, 1);
    expect(waitingTurns(SK).map((i) => i.id)).toEqual([item.id]);
  });
});
