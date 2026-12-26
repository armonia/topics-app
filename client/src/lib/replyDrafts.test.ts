/**
 * The reply to a card lives on the server only: one sent from another device
 * does not come back here, and what is being typed here survives a re-read, a
 * server restart and a first read that failed.
 *
 * @covers TDRAFT-03
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { flushBoardDrafts } from './boardDraftsIO';
import { __resetReplyDrafts, peekReplyDraft, refreshReplyDrafts, setReplyDraft } from './replyDrafts';

const REAL_FETCH = globalThis.fetch;
const REAL_NOW = Date.now;
let server: Record<string, string>;
/** The server is restarting: reads, writes or both answer 503. */
let down: { get: boolean; put: boolean };

beforeEach(() => {
  __resetReplyDrafts();
  server = {};
  down = { get: false, put: false };
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const put = init?.method === 'PUT';
    if (put ? down.put : down.get) return new Response('restarting', { status: 503 });
    if (put) server = JSON.parse(String(init!.body));
    return new Response(JSON.stringify({ value: server }), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  flushBoardDrafts();
  __resetReplyDrafts();
  globalThis.fetch = REAL_FETCH;
  Date.now = REAL_NOW;
});

/** Time for a queued write or read to run to its end. */
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('reply drafts', () => {
  test('a reply sent from another device is gone at the next read', async () => {
    server = { 'task-a': 'written here' };
    await refreshReplyDrafts();
    expect(peekReplyDraft('task-a')).toBe('written here');
    server = {};
    await refreshReplyDrafts();
    expect(peekReplyDraft('task-a')).toBe('');
  });

  test('what was just typed here is not overwritten by a re-read', async () => {
    await refreshReplyDrafts();
    setReplyDraft('task-b', 'still typing');
    await refreshReplyDrafts();
    expect(peekReplyDraft('task-b')).toBe('still typing');
  });

  test('a write refused by a restarting server is not undone by a later read, and goes again', async () => {
    server = { 'task-d': 'long' };
    await refreshReplyDrafts();
    down.put = true;
    setReplyDraft('task-d', 'long reply');
    flushBoardDrafts();
    await settle();
    const later = REAL_NOW() + 10_000;
    Date.now = () => later;
    await refreshReplyDrafts();
    expect(peekReplyDraft('task-d')).toBe('long reply');
    down.put = false;
    flushBoardDrafts();
    await settle();
    expect(server['task-d']).toBe('long reply');
  });

  test('a window going to the background reads the map before writing it', async () => {
    server = { 'task-e': 'sent from the phone soon' };
    await refreshReplyDrafts();
    setReplyDraft('task-f', 'typed here');
    server = { 'task-g': 'written on the phone' };
    flushBoardDrafts(false);
    await settle();
    expect(server).toEqual({ 'task-g': 'written on the phone', 'task-f': 'typed here' });
  });

  test('after a failed first read nothing is written over the other cards', async () => {
    server = { 'task-other': 'kept' };
    down.get = true;
    await refreshReplyDrafts();
    setReplyDraft('task-c', 'early');
    flushBoardDrafts();
    await settle();
    expect(server).toEqual({ 'task-other': 'kept' });
    down.get = false;
    await refreshReplyDrafts();
    flushBoardDrafts();
    await settle();
    expect(server).toEqual({ 'task-other': 'kept', 'task-c': 'early' });
  });
});
