import { describe, expect, test } from 'bun:test';
import { taskWaitsOnPerson } from '../components/Board/boardLanes';
import { boardWaitGroups, boardWorkCounts, cardStanding } from './boardTabCounts';
import type { BoardTask, TaskStatus } from './board';

/**
 * @covers KANBAN-06, KANBAN-108, ATTN-16
 */
/** A card with the fields the work counts read: status, dispatch, checks, land, the person. */
const waits = (reason: string) => ({ reason }) as BoardTask['waitOnPerson'];

function card(status: TaskStatus, over: Partial<BoardTask> = {}, projectId = 'p'): BoardTask {
  return { humanAsk: 'Is the new page right?', humanAskClass: 'visual', projectId, status, dispatchState: null, checksState: null, ...over } as BoardTask;
}

describe('cardStanding: it waits for you, an agent is on it, it waits on something else, or none (BGVIS-10)', () => {
  test('a wait that is not the person\'s is not in their number: technical, system, news, no question', () => {
    for (const humanAskClass of ['technical', 'system']) expect(cardStanding(card('review', { waitOnPerson: waits('human_ask'), humanAskClass }))).toBeNull();
    // A written question with no class is still theirs.
    expect(cardStanding(card('review', { waitOnPerson: waits('human_ask'), humanAskClass: null }))).toBe('needsYou');
    expect(cardStanding(card('review', { waitOnPerson: waits('human_ask'), humanAskKind: 'news' }))).toBeNull();
    expect(cardStanding(card('review', { waitOnPerson: waits('review'), humanAsk: undefined }))).toBeNull();
    // Declared as something only their hands can do: theirs, whatever the class.
    expect(cardStanding(card('review', { waitOnPerson: waits('human_ask'), humanAskClass: null, humanAskKind: 'password' }))).toBe('needsYou');
  });

  test('an agent on it now, in progress or already started from Todo, is work', () => {
    for (const state of ['working', 'starting'] as const) expect(cardStanding(card('in_progress', { dispatchState: state }))).toBe('working');
    expect(cardStanding(card('in_progress', { dispatchState: 'working', checksState: 'running' }))).toBe('working');
  });

  test('a card that waits for the person is one of theirs, with its agent on it too, and in no other number', () => {
    expect(cardStanding(card('in_progress', { dispatchState: 'working', waitOnPerson: waits('question') }))).toBe('needsYou');
    expect(cardStanding(card('review', { waitOnPerson: waits('review'), checksState: 'running' }))).toBe('needsYou');
    // Outside Review: a question in the backlog, a card given up.
    expect(cardStanding(card('backlog', { waitOnPerson: waits('waits') }))).toBe('needsYou');
    expect(cardStanding(card('todo', { waitOnPerson: waits('human_ask'), dispatchState: 'waiting' }))).toBe('needsYou');
  });

  test('its agent stopped on a permission or a question is theirs too; stopped by the load of the machine it is not', () => {
    const held = (reason: 'permission' | 'question' | 'load') => card('in_progress', { dispatchState: 'working', workHeld: { since: '2026-12-31T10:00:00Z', reason } });
    expect((['permission', 'question', 'load'] as const).map((r) => cardStanding(held(r)))).toEqual(['needsYou', 'needsYou', 'working']);
    expect(boardWorkCounts([held('permission'), held('load')], 'p')).toEqual([{ kind: 'needsYou', n: 1 }, { kind: 'working', n: 1 }]);
  });

  test('a closed or archived card is nobody\'s, whatever it still says', () => {
    expect(cardStanding(card('done', { waitOnPerson: waits('review') }))).toBeNull();
    expect(cardStanding(card('review', { waitOnPerson: waits('review'), archived: true }))).toBeNull();
  });

  test('a queue is not work: in Todo or in progress, with no agent on it', () => {
    for (const status of ['todo', 'in_progress'] as const) expect(cardStanding(card(status, { dispatchState: 'queued' }))).toBeNull();
    expect(cardStanding(card('in_progress'))).toBeNull();
    expect(cardStanding(card('backlog'))).toBeNull();
  });

  test('deferred on a condition, or past its agent and waiting on its checks: pending', () => {
    expect(cardStanding(card('todo', { dispatchState: 'waiting' }))).toBe('pending');
    expect(cardStanding(card('in_progress', { checksState: 'running' }))).toBe('pending');
    // The CI phase: in review, not waiting on a person.
    expect(cardStanding(card('review', { checksState: 'running', reviewPlace: { section: 'moving', at: { key: 'board.review.at.checks' }, lands: true } }))).toBe('pending');
  });
});

describe('boardWorkCounts: the numbers of the tile, the tab and the board are one', () => {
  const tasks = [
    card('in_progress', { dispatchState: 'working' }, 'a'),
    card('in_progress', { dispatchState: 'working' }, 'b'),
    card('in_progress', { dispatchState: 'working', waitOnPerson: waits('question') }, 'b'),
    card('in_progress', { checksState: 'running' }, 'a'),
    card('todo', { dispatchState: 'waiting' }, 'b'),
    card('todo', {}, 'a'),
    card('review', { waitOnPerson: waits('review') }, 'a'),
    card('backlog', { waitOnPerson: waits('parked') }, 'a'),
    card('done', { waitOnPerson: waits('review') }, 'a'),
  ];
  const standing = (kind: string) => tasks.filter((t) => cardStanding(t) === kind).length;

  test('needs you first, then working, then pending; the amber and the blue are how each card stands, the amber is the filter\'s too', () => {
    expect(boardWorkCounts(tasks, null)).toEqual([{ kind: 'needsYou', n: 3 }, { kind: 'working', n: 2 }, { kind: 'pending', n: 2 }]);
    expect([standing('needsYou'), standing('working')]).toEqual([3, 2]);
    expect(tasks.filter((t) => t.status !== 'done' && taskWaitsOnPerson(t)).length).toBe(3);
  });

  test('one board, or a family of boards', () => {
    expect(boardWorkCounts(tasks, 'b')).toEqual([{ kind: 'needsYou', n: 1 }, { kind: 'working', n: 1 }, { kind: 'pending', n: 1 }]);
    expect(boardWorkCounts(tasks, ['a', 'b'])).toEqual(boardWorkCounts(tasks, null));
  });

  test('the tooltip says what the number is made of', () => {
    expect(boardWaitGroups(tasks.map((t, i) => ({ ...t, id: `${i}`, text: `card ${i}` })), null).map((g) => [g.status, g.count])).toEqual([['review', 1], ['parked', 1], ['question', 1]]);
  });

  test('a board with nothing open shows nothing', () => {
    expect(boardWorkCounts([card('todo'), card('done')], null)).toEqual([]);
    expect(boardWorkCounts(null, null)).toEqual([]);
  });
});
