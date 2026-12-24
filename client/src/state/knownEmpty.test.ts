/** @covers CHAT-01 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { forgetKnownEmpty, knownEmpty } from './knownEmpty';
import { __setQueueStorage, enqueueTurn } from './chatQueue';
import { __resetTopicPreviews, applyMessagePreview } from './topicPreviews';

const g = globalThis as Record<string, unknown>;
const saved = g.localStorage;
const KEY = 'messages-cache-s1';
let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  g.localStorage = {
    get length() { return store.size; },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  __setQueueStorage(null);
  __resetTopicPreviews();
});
afterEach(() => {
  __resetTopicPreviews();
  __setQueueStorage(null);
  if (saved === undefined) delete g.localStorage; else g.localStorage = saved;
});

describe('a chat the device knows is empty', () => {
  test('the empty copy says so; no copy, or one with rows, does not', () => {
    expect(knownEmpty('t1', 's1')).toBe(false);
    store.set(KEY, '[{"id":"m1"}]');
    expect(knownEmpty('t1', 's1')).toBe(false);
    store.set(KEY, '[]');
    expect(knownEmpty('t1', 's1')).toBe(true);
  });

  test('a message seen from outside the pane outweighs the old copy', () => {
    store.set(KEY, '[]');
    applyMessagePreview('t1', 'assistant', 'done');
    expect(knownEmpty('t1', 's1')).toBe(false);
  });

  test('a waiting message means a turn is in flight', () => {
    store.set(KEY, '[]');
    enqueueTurn('s1', 'and then the tests');
    expect(knownEmpty('t1', 's1')).toBe(false);
  });

  test('the first message drops the empty copy, and never a full one', () => {
    store.set(KEY, '[]');
    forgetKnownEmpty('s1');
    expect(store.has(KEY)).toBe(false);
    store.set(KEY, '[{"id":"m1"}]');
    forgetKnownEmpty('s1');
    expect(store.has(KEY)).toBe(true);
  });
});
