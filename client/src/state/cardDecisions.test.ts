/** @covers KANBAN-REVIEW-DECIDE-01 */
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import type { BoardTask } from '../lib/board';
import { boardWaitGroups, boardWorkCounts } from '../lib/boardTabCounts';
import { __resetBoardTasks, getCountedTasks, setBoardTasks } from '../lib/boardTasksStore';
import { HOLD_MS, LEFT_MS, SETTLE_MS, __decisions, __resetDecisions, __unsent, leavePage, changeDecision, decide, dropDecision, giveUpChanged, orderOf, withDecisions } from './cardDecisions';

import { apiFetch, keepAlive } from '../lib/shell/net';
const card = (id: string, over: Partial<BoardTask> = {}) => ({ id, text: id, status: 'review', archived: false, deliveryCommit: 'abc', ...over }) as BoardTask;
const phase = (id: string) => __decisions().get(id)?.phase;
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

let sent: string[] = [];
const choose = (task: BoardTask, hold: boolean, ok = true) => decide({
  task, question: 'q', said: 'Sì', next: '', hold, commits: hold, changeable: !hold, send: async () => { sent.push(task.id); return ok; },
});

describe('what was just decided', () => {
  beforeEach(() => { jest.useFakeTimers(); sent = []; __resetDecisions(); });
  afterEach(() => { __resetDecisions(); jest.useRealTimers(); });

  test('an answer leaves at once, and the card keeps its place until the time is over', async () => {
    choose(card('a'), false);
    await settle();
    expect([sent, phase('a')]).toEqual([['a'], 'sent']);
    // The server already has it at work: the row drawn is still the one that was answered.
    expect(withDecisions([card('a', { status: 'in_progress' }), card('b')], __decisions(), new Map()).map((t) => t.status)).toEqual(['review', 'review']);
    // Approved and gone from the list: still drawn.
    expect(withDecisions([card('b')], __decisions(), new Map()).map((t) => t.id)).toEqual(['b', 'a']);
    jest.advanceTimersByTime(SETTLE_MS);
    expect(phase('a')).toBeUndefined();
  });

  test('while a decision is in sight the cards keep the order they had, and a new one waits at the foot', () => {
    const at = (id: string, updatedAt: string) => card(id, { updatedAt });
    const was = orderOf([at('a', '3'), at('b', '2'), at('c', '1')]);
    choose(card('a'), true);
    const now = [at('a', '3'), at('b', '2'), at('c', '9'), at('new', '8')];
    expect(withDecisions(now, __decisions(), was).slice(1).map((t) => [t.id, t.updatedAt])).toEqual([['b', '2'], ['c', '1'], ['new', '1']]);
    dropDecision('a');
    expect(withDecisions(now, __decisions(), was)).toBe(now);
  });

  test('what cannot be undone leaves after the pause, once, and «Undo» stops it', async () => {
    choose(card('a'), true);
    choose(card('b'), true);
    choose(card('a'), true);
    jest.advanceTimersByTime(HOLD_MS - 1);
    expect(sent).toEqual([]);
    dropDecision('b');
    jest.advanceTimersByTime(1);
    await settle();
    expect(sent).toEqual(['a']);
    expect(phase('b')).toBeUndefined();
    // It cannot be changed any more: the card says it has left, and goes.
    expect(phase('a')).toBe('sent');
    jest.advanceTimersByTime(LEFT_MS);
    expect(phase('a')).toBeUndefined();
  });

  test('the page closed in the pause: what cannot be undone never leaves, and is written down until answered again', () => {
    choose(card('a'), true);
    leavePage();
    jest.advanceTimersByTime(HOLD_MS * 2);
    expect([sent, phase('a')]).toEqual([[], undefined]);
    expect(__unsent()).toEqual([{ id: 'a', title: 'a', said: 'Sì' }]);
    choose(card('a'), true);
    expect(__unsent()).toEqual([]);
  });

  test('the page hidden in the pause: what can be undone leaves at once, once, and the second event finds nothing', async () => {
    decide({ task: card('a'), question: 'q', said: 'Sì', next: '', hold: true, commits: false, changeable: false, send: async () => { sent.push('a'); return true; } });
    leavePage();
    leavePage();
    await settle();
    expect([sent, phase('a'), __unsent()]).toEqual([['a'], 'sent', []]);
    jest.advanceTimersByTime(HOLD_MS * 2);
    expect(sent).toEqual(['a']);
  });

  test('what leaves with the page asks the server in a request that outlives it, and nothing else does', async () => {
    const asked: (boolean | undefined)[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => { asked.push(init?.keepalive); return new Response('{}'); }) as typeof fetch;
    try {
      await apiFetch('/api/x', { method: 'POST' });
      await keepAlive(() => apiFetch('/api/x', { method: 'POST' }));
      expect(asked).toEqual([undefined, true]);
    } finally { globalThis.fetch = real; }
  });

  test('a card that changed under the choice, or is gone, gives it up; one that did not keeps it', () => {
    for (const id of ['same', 'moved', 'gone']) choose(card(id), true);
    const live = new Map([card('same'), card('moved', { deliveryCommit: 'def' })].map((t) => [t.id, t]));
    expect(giveUpChanged(live).sort()).toEqual(['gone', 'moved']);
    expect(phase('same')).toBe('held');
  });

  test('a refused answer gives the card back at once', async () => {
    choose(card('a'), false, false);
    await settle();
    expect(phase('a')).toBeUndefined();
  });

  test('«Change» keeps the card until another answer is given', async () => {
    choose(card('a'), false);
    await settle();
    changeDecision('a');
    jest.advanceTimersByTime(SETTLE_MS * 3);
    expect(phase('a')).toBe('changing');
    choose(card('a'), false);
    await settle();
    expect([sent, phase('a')]).toEqual([['a', 'a'], 'sent']);
  });
});

test('an answer held leaves every number at once, and «Undo» puts it back in all of them', () => {
  __resetDecisions();
  __resetBoardTasks();
  const card = { id: 'x', projectId: 'p', status: 'review', text: 'Card', humanAsk: 'Is the new page right?', humanAskClass: 'decision', waitOnPerson: { reason: 'human_ask' }, updatedAt: '2026-12-31T10:00:00Z' } as unknown as BoardTask;
  setBoardTasks([card]);
  const numbers = () => [boardWorkCounts(getCountedTasks(), null).find((c) => c.kind === 'needsYou')?.n ?? 0, boardWorkCounts(getCountedTasks(), 'p').find((c) => c.kind === 'needsYou')?.n ?? 0, boardWaitGroups(getCountedTasks(), null).length];
  expect(numbers()).toEqual([1, 1, 1]);
  decide({ task: card, question: 'Ok?', said: 'Sì', next: '', words: 'Sì', changeable: true, height: undefined, hold: true, commits: false, send: async () => true });
  expect(numbers()).toEqual([0, 0, 0]);
  dropDecision('x');
  expect(numbers()).toEqual([1, 1, 1]);
});
