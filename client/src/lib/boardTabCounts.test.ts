import { describe, expect, test } from 'bun:test';
import { boardTabCounts, boardWorkCounts, cardWorkKind, SUMMARY_STATUSES } from './boardTabCounts';
import type { BoardTask, TaskStatus } from './board';

/** Solo i due campi che la funzione legge: un finto completo sarebbe trenta
 *
 * @covers KANBAN-06
 *  righe di rumore che non partecipano a nessuna asserzione. */
function task(projectId: string, status: TaskStatus): BoardTask {
  return { projectId, status, ...(status === 'review' ? { waitOnPerson: { reason: 'review' } } : {}) } as BoardTask;
}

const TASKS: BoardTask[] = [
  task('topics-a1b2', 'review'),
  task('topics-a1b2', 'review'),
  task('topics-a1b2', 'in_progress'),
  task('topics-a1b2', 'backlog'),
  task('topics-a1b2', 'done'),
  task('quadra-c3d4', 'review'),
  task('quadra-c3d4', 'todo'),
];

describe('boardTabCounts', () => {
  test('a parent board with merged projects (accorpa) counts the family, not the others', () => {
    expect(boardTabCounts(TASKS, ['topics-a1b2', 'quadra-c3d4'])).toEqual([{ status: 'review', n: 3 }, { status: 'in_progress', n: 1 }]);
    expect(boardTabCounts(TASKS, ['quadra-c3d4'])).toEqual([{ status: 'review', n: 1 }]);
    expect(boardTabCounts(TASKS, 'quadra-c3d4')).toEqual([{ status: 'review', n: 1 }]);
  });

  test('conta gli stati riassunti su tutti i progetti', () => {
    expect(boardTabCounts(TASKS)).toEqual([
      { status: 'review', n: 3 },
      { status: 'in_progress', n: 1 },
    ]);
  });

  test('review viene prima di in corso: è l\'ordine in cui si rinuncia', () => {
    expect(boardTabCounts(TASKS).map((c) => c.status)).toEqual([...SUMMARY_STATUSES]);
  });

  test('la coda e il lavoro chiuso non si contano', () => {
    // backlog, todo e done ci sono in `TASKS` e non compaiono da nessuna parte:
    // la somma dei conteggi è solo review + in_progress.
    const somma = boardTabCounts(TASKS).reduce((s, c) => s + c.n, 0);
    expect(somma).toBe(4);
  });

  test('con un progetto conta SOLO i suoi', () => {
    expect(boardTabCounts(TASKS, 'quadra-c3d4')).toEqual([{ status: 'review', n: 1 }]);
  });

  test('gli zeri non si disegnano: niente riga per uno stato vuoto', () => {
    expect(boardTabCounts([task('x-1', 'in_progress')])).toEqual([{ status: 'in_progress', n: 1 }]);
  });

  test('niente da dire = lista vuota (la tab resta com\'era)', () => {
    expect(boardTabCounts([task('x-1', 'backlog')])).toEqual([]);
    expect(boardTabCounts([])).toEqual([]);
    expect(boardTabCounts(null)).toEqual([]);
    expect(boardTabCounts(undefined)).toEqual([]);
  });

  test('un progetto senza task non eredita i numeri degli altri', () => {
    // Il caso che conta davvero: la tab di progetto NON deve mai mostrare il
    // totale globale quando la sua board è vuota.
    expect(boardTabCounts(TASKS, 'nessuno-z9')).toEqual([]);
  });

  test('review counts what waits on a PERSON, steps included: a parent in backlog says its steps', () => {
    const tasks = [
      { projectId: 'p', status: 'review', waitOnPerson: { reason: 'review' } } as BoardTask,
      { projectId: 'p', status: 'review', stage: 'ci' } as BoardTask,
      { projectId: 'p', status: 'backlog', subtaskReviewCount: 3 } as BoardTask,
    ];
    expect(boardTabCounts(tasks)).toEqual([{ status: 'review', n: 4 }]);
  });
});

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

  test('past its agent, a card waiting on its checks or the land queue waits', () => {
    expect(cardWorkKind(card('in_progress', { checksState: 'running' }))).toBe('pending');
    expect(cardWorkKind(card('in_progress', { landIntent: 'auto' }))).toBe('pending');
    // The CI phase: in review, not waiting on a person.
    expect(cardWorkKind(card('review', { checksState: 'running' }))).toBe('pending');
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
