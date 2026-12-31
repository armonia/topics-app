import { describe, expect, test } from 'bun:test';
import { boardWorkCounts, cardWorkKind } from './boardTabCounts';
import type { BoardTask, TaskStatus } from './board';

/**
 * @covers KANBAN-06
 */
/** A card with the fields the work counts read: status, dispatch, checks, land, the person. */
function card(status: TaskStatus, over: Partial<BoardTask> = {}, projectId = 'p'): BoardTask {
  return { projectId, status, dispatchState: null, checksState: null, ...over } as BoardTask;
}

describe('cardWorkKind: working, pending or neither (BGVIS-10)', () => {
  test('a card in progress with its agent at work works', () => {
    expect(cardWorkKind(card('in_progress', { dispatchState: 'working' }))).toBe('working');
    expect(cardWorkKind(card('in_progress', { dispatchState: 'starting' }))).toBe('working');
  });

  test('a Todo card deferred on a condition waits, a plain queued one is a queue', () => {
    expect(cardWorkKind(card('todo', { dispatchState: 'waiting' }))).toBe('pending');
    expect(cardWorkKind(card('todo', { dispatchState: 'queued' }))).toBeNull();
    expect(cardWorkKind(card('todo'))).toBeNull();
  });

  test('past its agent, a card waiting on its checks waits', () => {
    expect(cardWorkKind(card('in_progress', { checksState: 'running' }))).toBe('pending');
    // The CI phase: in review, not waiting on a person.
    expect(cardWorkKind(card('review', { checksState: 'running', reviewPlace: { section: 'moving', at: { key: 'board.review.at.checks' }, lands: true } }))).toBe('pending');
  });

  test('in progress with no wait known is still the work of its column', () => {
    expect(cardWorkKind(card('in_progress'))).toBe('working');
  });

  test('an agent at work wins over checks running: the card works', () => {
    expect(cardWorkKind(card('in_progress', { dispatchState: 'working', checksState: 'running' }))).toBe('working');
  });

  test('a review card that waits on a person is counted by the lit rollup, not here', () => {
    expect(cardWorkKind(card('review', { waitOnPerson: { reason: 'review' } as BoardTask['waitOnPerson'], checksState: 'running' }))).toBeNull();
    expect(cardWorkKind(card('done'))).toBeNull();
    expect(cardWorkKind(card('backlog'))).toBeNull();
  });
});

describe('boardWorkCounts: the three numbers, no zeros', () => {
  const tasks = [
    card('in_progress', { dispatchState: 'working' }, 'a'),
    card('in_progress', { dispatchState: 'working' }, 'b'),
    card('in_progress', { checksState: 'running' }, 'a'),
    card('todo', { dispatchState: 'waiting' }, 'b'),
    card('todo', {}, 'a'),
  ];

  test('needs you first, then working, then pending', () => {
    expect(boardWorkCounts(tasks, null, 3)).toEqual([
      { kind: 'needsYou', n: 3 }, { kind: 'working', n: 2 }, { kind: 'pending', n: 2 },
    ]);
  });

  test('one board, or a family of boards', () => {
    expect(boardWorkCounts(tasks, 'a', 0)).toEqual([{ kind: 'working', n: 1 }, { kind: 'pending', n: 1 }]);
    expect(boardWorkCounts(tasks, ['a', 'b'], 1)).toEqual([
      { kind: 'needsYou', n: 1 }, { kind: 'working', n: 2 }, { kind: 'pending', n: 2 },
    ]);
  });

  test('a board with nothing open shows nothing', () => {
    expect(boardWorkCounts([card('todo'), card('done')], null, 0)).toEqual([]);
    expect(boardWorkCounts(null, null, 0)).toEqual([]);
  });
});
