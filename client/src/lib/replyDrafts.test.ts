/**
 * The reply to a card lives on the server only: one sent from another device
 * does not come back here, and what is being typed here survives a re-read.
 *
 * @covers TDRAFT-03
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { flushBoardDrafts } from './boardDraftsIO';
import { __resetReplyDrafts, peekReplyDraft, refreshReplyDrafts, setReplyDraft } from './replyDrafts';

const REAL_FETCH = globalThis.fetch;
let server: Record<string, string>;

beforeEach(() => {
  __resetReplyDrafts();
  server = {};
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PUT') server = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ value: server }), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  flushBoardDrafts();
  globalThis.fetch = REAL_FETCH;
});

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

  test('typing before the first read keeps the replies of the other cards', async () => {
    server = { 'task-other': 'kept' };
    setReplyDraft('task-c', 'early');
    await refreshReplyDrafts();
    flushBoardDrafts();
    expect(server).toEqual({ 'task-other': 'kept', 'task-c': 'early' });
  });
});
