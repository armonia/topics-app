/**
 * The store of the close verdicts: the server's list, kept live by the frames
 * of single chats, and never set back by a read that left before a frame.
 *
 * @covers CHAT-CLOSE-02
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { CloseState } from '../../../shared/close-state';
import { closeStateApi } from '../lib/api';
import { loadCloseStates, readCloseState, setCloseState } from './closeStates';

const closable: CloseState = { phase: 'closable', waits: [], handoff: null };
const undeclared: CloseState = { phase: 'undeclared', waits: [], handoff: null };
const waiting: CloseState = { phase: 'waiting', waits: [{ key: 'card:c1', kind: 'card', label: 'Fix the login', taskId: 'c1' }], handoff: null };

/** One macrotask, so a resolved GET reaches its `.then`. */
const settle = () => new Promise((r) => setTimeout(r, 0));

const originalListAll = closeStateApi.listAll;
afterEach(async () => {
  closeStateApi.listAll = async () => ({ states: {} });
  loadCloseStates();
  await settle();
  closeStateApi.listAll = originalListAll;
});

describe('the close verdicts', () => {
  test('the first read fills the store, a chat that is not in it has no verdict', async () => {
    closeStateApi.listAll = async () => ({ states: { t1: closable } });
    loadCloseStates();
    await settle();
    expect(readCloseState('t1')).toEqual(closable);
    expect(readCloseState('t2')).toBeUndefined();
  });

  test('a frame replaces the verdict of its chat only, and null takes it away', () => {
    setCloseState('t1', closable);
    setCloseState('t2', waiting);
    setCloseState('t1', waiting);
    expect(readCloseState('t1')).toEqual(waiting);
    setCloseState('t1', undeclared);
    expect(readCloseState('t1')).toEqual(undeclared);
    setCloseState('t1', null);
    expect(readCloseState('t1')).toBeUndefined();
    expect(readCloseState('t2')).toEqual(waiting);
  });

  test('a frame that lands while a read is in flight wins over it, the other chats come from the read', async () => {
    let answer!: (v: { states: Record<string, CloseState> }) => void;
    closeStateApi.listAll = () => new Promise((r) => { answer = r; });
    setCloseState('t3', waiting); // before the read: the read is newer
    loadCloseStates();
    setCloseState('t1', closable);
    setCloseState('t2', null);
    answer({ states: { t1: waiting, t2: waiting, t3: closable } });
    await settle();
    expect(readCloseState('t1')).toEqual(closable);
    expect(readCloseState('t2')).toBeUndefined();
    expect(readCloseState('t3')).toEqual(closable);
  });

  test('a read after a reconnect drops the chats the server no longer lists', async () => {
    setCloseState('t1', waiting);
    closeStateApi.listAll = async () => ({ states: { t2: closable } });
    loadCloseStates();
    await settle();
    expect(readCloseState('t1')).toBeUndefined();
    expect(readCloseState('t2')).toEqual(closable);
  });

  test('a read that fails leaves what the frames said', async () => {
    setCloseState('t1', waiting);
    closeStateApi.listAll = async () => { throw new Error('offline'); };
    loadCloseStates();
    await settle();
    expect(readCloseState('t1')).toEqual(waiting);
  });
});
