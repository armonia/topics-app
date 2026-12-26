/**
 * What the person wrote wins over the copies that can be fetched again, on a
 * storage with a real quota.
 *
 * @covers CHAT-QUEUE-01
 */
import { afterAll, beforeEach, describe, expect, jest, test } from 'bun:test';
import { enqueue, OUTBOUND_QUEUE_KEY, readQueue } from '../hooks/outboundQueue';
import { __setQueueStorage, enqueueTurn, getQueue, hasQueuePersistError, queueKey, subscribeQueue } from '../state/chatQueue';
import type { BoardTask } from './board';
import * as boardRowsCache from './boardRowsCache';

const QUOTA = 5_242_880;
const bytes = (s: string) => Buffer.byteLength(s);

/** `localStorage` with the quota of WebKit, counted on keys and values. */
class QuotaStorage {
  readonly map = new Map<string, string>();
  get length() { return this.map.size; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  getItem(k: string) { return this.map.get(k) ?? null; }
  removeItem(k: string) { this.map.delete(k); }
  used(prefix = '') {
    let n = 0;
    for (const [k, v] of this.map) if (k.startsWith(prefix)) n += bytes(k) + bytes(v);
    return n;
  }
  setItem(k: string, v: string) {
    const old = this.map.get(k);
    const next = this.used() - (old === undefined ? 0 : bytes(k) + bytes(old)) + bytes(k) + bytes(v);
    if (next > QUOTA) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
    this.map.set(k, v);
  }
  /** Leaves less than 10 bytes. */
  fill(key: string) { this.setItem(key, 'x'.repeat(QUOTA - this.used() - key.length - 5)); }
}

// One instance for the whole file: a delayed writer keeps the storage it was born with.
const store = new QuotaStorage();
const target = globalThis as unknown as { localStorage?: unknown };
const original = target.localStorage;

const rows = (n: number, chars: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `t${i}`, status: 'todo', text: 'x'.repeat(chars) })) as unknown as BoardTask[];
const seed = (scope: string, chars: number) =>
  store.map.set(`board-rows-cache:${scope}`, JSON.stringify(rows(200, Math.round(chars / 200) - 40)));

const warn = console.warn;
beforeEach(() => {
  store.map.clear();
  target.localStorage = store;
  __setQueueStorage(null);
  console.warn = () => {};
});
afterAll(() => {
  console.warn = warn;
  target.localStorage = original;
  __setQueueStorage(null);
});

describe('the copies of the boards share one budget', () => {
  test('ten big boards stay under it, and the last one looked at is there', () => {
    for (let i = 0; i < 10; i++) boardRowsCache.writeBoardRowsCache(`ten-${i}`, rows(200, 4_000));
    expect(store.used('board-rows-cache:')).toBeLessThan(401_000);
    const last = boardRowsCache.readBoardRowsCache('ten-9');
    expect(last?.[0]?.id).toBe('t0');
    expect(last!.length).toBeGreaterThan(20);
    expect(boardRowsCache.readBoardRowsCache('ten-0')).toBeNull();
  });

  test('a delayed write does not bring back a board that left', () => {
    jest.useFakeTimers();
    try {
      boardRowsCache.writeBoardRowsCache('late-old', rows(200, 4_000));
      boardRowsCache.writeBoardRowsCache('late-old', rows(200, 4_001)); // waits a minute
      boardRowsCache.writeBoardRowsCache('late-a', rows(200, 4_000));
      boardRowsCache.writeBoardRowsCache('late-b', rows(200, 4_000));
      jest.advanceTimersByTime(120_000);
      expect([...store.map.keys()].sort()).toEqual(['board-rows-cache:late-a', 'board-rows-cache:late-b']);
    } finally {
      jest.useRealTimers();
    }
  });

  test('what an older build stored is cut at startup, the board on screen stays', () => {
    // The sizes read from a real archive on 25/12/2026.
    seed('all', 1_250_000);
    seed('project-a|live', 820_000);
    seed('project-b|live', 683_000);
    seed('project-c|live', 150_000);
    const before = store.used('board-rows-cache:');
    boardRowsCache.readBoardRowsCache('all');
    boardRowsCache.readBoardRowsCache('project-a|live');
    boardRowsCache.pruneBoardRowsCaches();
    const after = store.used('board-rows-cache:');
    console.info(JSON.stringify({ probe: 'board-copies-bytes', before, after }));
    expect(after).toBeLessThan(401_000);
    expect(boardRowsCache.readBoardRowsCache('project-a|live')!.length).toBeGreaterThan(20);
    expect(boardRowsCache.readBoardRowsCache('all')!.length).toBeGreaterThan(20);
  });
});

describe('a queued message on a full storage', () => {
  test('full of copies: it is saved, and the notice never lights', () => {
    seed('all', 1_250_000);
    seed('project-a|live', 820_000);
    store.setItem('draft:t1', 'mine');
    store.fill('messages-cache-big');
    enqueueTurn('full-of-copies', 'hello');
    expect(hasQueuePersistError('full-of-copies')).toBe(false);
    expect(store.getItem(queueKey('full-of-copies'))).toContain('hello');
    expect(store.getItem('draft:t1')).toBe('mine');
  });

  test('the undelivered messages make room the same way, the message copies after the boards', () => {
    store.setItem('messages-expired-queue', '[]');
    store.fill('messages-cache-big');
    enqueue(store, OUTBOUND_QUEUE_KEY, { sessionKey: 's', content: 'hello', timestamp: '2026-12-25T10:00:00Z', id: 'a' });
    expect(readQueue(store, OUTBOUND_QUEUE_KEY)).toHaveLength(1);
    expect(store.getItem('messages-expired-queue')).toBe('[]');
  });

  test('full of what must not leave: the notice stays, nothing disappears, both messages are kept', () => {
    for (const k of ['draft:t1', 'pane-store-v2', 'browser-history-a', 'messages-outbound-queue', 'topics-settings']) store.setItem(k, 'mine');
    store.fill('browser-history-b');
    const before = new Map(store.map);
    enqueueTurn('no-room', 'first');
    enqueueTurn('no-room', 'second');
    expect(hasQueuePersistError('no-room')).toBe(true);
    expect(store.map).toEqual(before);
    expect(getQueue('no-room').map((i) => i.content)).toEqual(['first', 'second']);
  });

  test('room comes back: the queue is saved and the notice goes off by itself', () => {
    jest.useFakeTimers();
    try {
      store.fill('browser-history-b');
      enqueueTurn('room-back', 'hello');
      const shown = getQueue('room-back');
      let told = 0;
      const off = subscribeQueue('room-back', () => told++);
      jest.advanceTimersByTime(30_000);
      expect(hasQueuePersistError('room-back')).toBe(true);
      expect(told).toBe(0);
      store.removeItem('browser-history-b');
      jest.advanceTimersByTime(30_000);
      off();
      expect(hasQueuePersistError('room-back')).toBe(false);
      expect(store.getItem(queueKey('room-back'))).toContain('hello');
      expect(told).toBe(1);
      // The chat redraws the notice only when it is handed another array.
      expect(getQueue('room-back')).not.toBe(shown);
    } finally {
      jest.useRealTimers();
    }
  });

  test('while unsaved, a message another window sent does not come back, and one it adds is kept', () => {
    const item = (id: string) => ({ id, content: id, queuedAt: '2026-12-25T10:00:00Z' });
    const key = queueKey('two-windows');
    store.setItem(key, JSON.stringify([item('a')]));
    store.fill('browser-history-b');
    enqueueTurn('two-windows', 'mine');
    store.map.set(key, JSON.stringify([item('b')])); // the other window took a, added b
    enqueueTurn('two-windows', 'mine too');
    expect(getQueue('two-windows').map((i) => i.content)).toEqual(['mine', 'b', 'mine too']);
  });
});

describe('what is typed in the new tab, in a new chat and in a file, on a storage full of copies', () => {
  const full = () => {
    store.removeItem('messages-cache-big');
    store.removeItem('board-rows-cache:all');
    seed('all', 1_250_000);
    store.fill('messages-cache-big');
  };

  test('each of them is saved', async () => {
    const { closeDraft, keepText, keptText } = await import('./newTabDraft');
    const { carryDraftText, returnFirstSend, savePendingFirstSend } = await import('../state/pendingFirstSend');
    const { draftTextKey } = await import('../state/draftPane');
    const long = 'word '.repeat(200);
    full();
    keepText('tab-1', long);
    expect(store.getItem('new-tab-text:tab-1')).toBe(long);
    full();
    closeDraft('tab-1');
    expect(keptText('tab-1')).toBe(long);
    full();
    savePendingFirstSend('draft:full', long);
    returnFirstSend('draft:full', long);
    expect(store.getItem(draftTextKey('draft:full'))).toBe(long);
    full();
    carryDraftText('draft:full', 'topic-1', 'something else');
    expect(store.getItem(draftTextKey('topic-1'))).toBe(long);
  });

  test('a file too, but never one that may hold keys', async () => {
    const { createUnsavedText } = await import('./unsavedText');
    const editor = createUnsavedText();
    full();
    expect(editor.typed('/p/notes.txt', '/p/notes.txt', 'a', 'typed '.repeat(200))).toBe(true);
    expect(store.used('unsaved-text:')).toBeGreaterThan(1_000);
    editor.settle('/p/notes.txt');
    full();
    const before = new Map(store.map);
    const had = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { value: new EventTarget(), configurable: true });
    try {
      expect(editor.typed('/p/.env', '/p/.env', 'a', 'KEY=1')).toBe(true);
      expect(store.map).toEqual(before);
      editor.settle('/p/.env');
    } finally {
      if (had) Object.defineProperty(globalThis, 'window', had);
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});
