/**
 * The task feed store: not-yet-read is not the same as empty, patching one
 * task in place, and the feed having exactly one owner.
 *
 * @covers KANBAN-06, KANBAN-WORK-CLOCK-01, FEEDCOST-07, FEEDCOST-10
 */
import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { BoardTask } from './board';
import {
  __resetBoardTasks, applyBoardFrame, getBoardTasks,
  getBoardTasksError, hasLoadedBoardTasks, markBoardTasksFailed, patchBoardTask,
  requestBoardTasksRefresh, setBoardTasks, setBoardTasksRefresher, subscribeBoardTasks,
} from './boardTasksStore';

const task = (id: string, over: Partial<BoardTask> = {}): BoardTask =>
  ({ id, projectId: 'pX', text: id, status: 'todo', kanbanOrder: 0, ...over } as BoardTask);

beforeEach(() => { __resetBoardTasks(); });

const updated = (card: BoardTask) => ({ type: 'task:updated', task: card });

describe('«non ho ancora letto» non è «non c\'è niente»', () => {
  test('a boot the list is empty and NOTHING has been read', () => {
    expect(getBoardTasks()).toEqual([]);
    expect(hasLoadedBoardTasks()).toBe(false);
  });

  test('a read that comes back empty-handed still stops the wait', () => {
    // Without this the cross-project board would spin on its waiting ring for
    // ever: the store never receives a write, so "loaded" never arrives.
    let woken = 0;
    subscribeBoardTasks(() => { woken++; });
    markBoardTasksFailed('server unreachable');
    expect(hasLoadedBoardTasks()).toBe(true);
    expect(getBoardTasks()).toEqual([]);
    expect(woken).toBe(1);
    markBoardTasksFailed('server unreachable');
    expect(woken).toBe(1); // already settled on the same failure: no empty wake-up
  });
});

/**
 * STOPPING THE WAITING RING IS NOT SAYING WHAT HAPPENED.
 *
 * The "settled" state on its own draws an empty board, or worse yesterday's
 * board (the seed from the local copy is born `loaded`), indistinguishable
 * from one just read. The two reads - the one that came back and the one that
 * never did - have to stay tellable apart by whoever draws, which is the only
 * way one of them can say so and the other stay quiet.
 */
describe('"read it, there is nothing" is not "I could not read"', () => {
  test('the failed read keeps the rows it had and says why', () => {
    setBoardTasks([task('a'), task('b')]);
    markBoardTasksFailed('Load failed');
    expect(getBoardTasks().map((t) => t.id)).toEqual(['a', 'b']);
    expect(getBoardTasksError()).toBe('Load failed');
  });

  test('a read that comes back clears the message, empty list included', () => {
    markBoardTasksFailed('Load failed');
    setBoardTasks([]);
    expect(hasLoadedBoardTasks()).toBe(true);
    expect(getBoardTasksError()).toBeNull();
  });

  test('a card that arrives on top leaves every other card the same object', () => {
    setBoardTasks([task('a'), task('b'), task('c')]);
    const before = getBoardTasks();
    setBoardTasks([task('new'), task('a'), task('b', { text: 'renamed' }), task('c')]);
    const after = getBoardTasks();
    expect(after[1]).toBe(before[0]!);
    expect(after[2]).not.toBe(before[1]!);
    expect(after[3]).toBe(before[2]!);
  });

  test('a different failure replaces the message, and wakes the readers', () => {
    markBoardTasksFailed('Load failed');
    let woken = 0;
    subscribeBoardTasks(() => { woken++; });
    markBoardTasksFailed('500 internal error');
    expect(getBoardTasksError()).toBe('500 internal error');
    expect(woken).toBe(1);
  });
});

describe('patchBoardTask', () => {
  test('identical wire frames preserve identities without serializing, saving, or notifying', () => {
    const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    let saves = 0;
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: () => null,
      setItem: () => { saves++; },
    } });
    const row = task('a', { labels: [{ label: 'bugfix', source: 'human' }], checksProgress: { done: 1, total: 2 } });
    setBoardTasks([row, task('b')]);
    const before = getBoardTasks();
    saves = 0;
    let callbacks = 0;
    const stop = subscribeBoardTasks(() => { callbacks++; });
    const stringify = spyOn(JSON, 'stringify');
    try {
      for (let i = 0; i < 20; i++) {
        const frame = structuredClone(row);
        // JSON object key order does not change the task's meaning.
        frame.checksProgress = { total: 2, done: 1 };
        expect(applyBoardFrame({ type: 'task:updated', task: frame })).toBe('plain');
      }
      const serializations = stringify.mock.calls.length;
      console.info(JSON.stringify({ probe: 'identical-board-frames', frames: 20, callbacks, saves, serializations }));
      expect(callbacks).toBe(0);
      expect(saves).toBe(0);
      expect(serializations).toBe(0);
      expect(getBoardTasks()).toBe(before);
      expect(getBoardTasks()[0]).toBe(row);
    } finally {
      stringify.mockRestore();
      stop();
      if (storageDescriptor) Object.defineProperty(globalThis, 'localStorage', storageDescriptor);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  test('a repeated full read is quiet, while changed nested data stays immediately reactive', () => {
    const row = task('a', { checksProgress: { done: 1, total: 2 }, dispatchState: 'working' });
    setBoardTasks([row, task('b')]);
    const before = getBoardTasks();
    let callbacks = 0;
    subscribeBoardTasks(() => { callbacks++; });
    setBoardTasks(structuredClone(before));
    expect(callbacks).toBe(0);
    expect(getBoardTasks()).toBe(before);

    patchBoardTask('a', { checksProgress: { done: 2, total: 2 } });
    expect(callbacks).toBe(1);
    expect(getBoardTasks()[0].checksProgress).toEqual({ done: 2, total: 2 });
    expect(getBoardTasks()[0].dispatchState).toBe('working');
    expect(getBoardTasks()[1]).toBe(before[1]);
  });

  test('a clock that stopped stops here too: the frame says so by leaving the field out', () => {
    setBoardTasks([task('a', { status: 'in_progress', agentMs: 0, workSince: '2026-12-23T10:00:00.000Z' })]);
    const held = { since: '2026-12-23T10:04:00.000Z', reason: 'question' as const };
    applyBoardFrame(updated(task('a', { status: 'in_progress', agentMs: 240_000, workHeld: held })));
    expect(getBoardTasks()[0].workSince).toBeUndefined();
    expect(getBoardTasks()[0].workHeld).toEqual(held);
    applyBoardFrame(updated(task('a', { status: 'in_progress', agentMs: 240_000, workSince: '2026-12-23T10:50:00.000Z' })));
    expect(getBoardTasks()[0].workHeld).toBeUndefined();
    // A patch of one field says nothing about the clock.
    patchBoardTask('a', { text: 'renamed' });
    expect(getBoardTasks()[0].workSince).toBe('2026-12-23T10:50:00.000Z');
  });

  test('a question the agent withdrew leaves the card, and so does an answer it has read', () => {
    const asked = { status: 'in_progress', openQuestions: [{ id: 'q1', question: 'Which name?' }], waitOnPerson: { kind: 'answer' } };
    setBoardTasks([task('a', asked as unknown as Partial<BoardTask>)]);
    applyBoardFrame(updated(task('a', { status: 'in_progress', owedAnswers: [{ id: 'q1' }] } as unknown as Partial<BoardTask>)));
    expect(getBoardTasks()[0].openQuestions).toBeUndefined();
    expect(getBoardTasks()[0].waitOnPerson).toBeUndefined();
    expect(getBoardTasks()[0].owedAnswers).toHaveLength(1);
    applyBoardFrame(updated(task('a', { status: 'in_progress' })));
    expect(getBoardTasks()[0].owedAnswers).toBeUndefined();
  });

  test('the optimistic patch is visible to EVERY reader of the store', () => {
    setBoardTasks([task('a'), task('b')]);
    patchBoardTask('b', { status: 'done' });
    expect(getBoardTasks().map((t) => t.status)).toEqual(['todo', 'done']);
  });

  test('an id that is not in the feed wakes nobody', () => {
    setBoardTasks([task('a')]);
    let woken = 0;
    subscribeBoardTasks(() => { woken++; });
    patchBoardTask('ghost', { status: 'done' });
    expect(woken).toBe(0);
    expect(getBoardTasks()[0].status).toBe('todo');
  });
});

/**
 * THE FRAME IS THE ANSWER.
 *
 * `task:updated` carries the whole card, so it is written into the store
 * instead of reading the feed again (FEEDCOST-07).
 * @covers FEEDCOST-07, FEEDCOST-10
 */
describe('writing a task:* frame instead of re-reading the feed', () => {
  test('same column: the row is written in place', () => {
    setBoardTasks([task('a'), task('b')]);
    expect(applyBoardFrame(updated(task('b', { text: 'renamed', priority: 3 })))).toBe('plain');
    expect(getBoardTasks().map((t) => t.text)).toEqual(['a', 'renamed']);
  });

  test('a field the frame does not carry survives the merge', () => {
    // A client newer than its server: the row keeps what it had instead of
    // losing it to an absent key.
    setBoardTasks([task('a', { dispatchState: 'working' })]);
    const frame = task('a');
    delete (frame as { dispatchState?: unknown }).dispatchState;
    applyBoardFrame(updated(frame));
    expect(getBoardTasks()[0].dispatchState).toBe('working');
  });

  test('a frame carrying the fields the feed drops leaves the row as the feed would bring it', () => {
    setBoardTasks([task('a'), task('b')]);
    applyBoardFrame(updated(task('b', { text: 'renamed', waitReason: 'quota', waitStreak: 1 } as Partial<BoardTask>)));
    const absorbed = getBoardTasks()[1];
    expect(absorbed.text).toBe('renamed');
    expect(Object.hasOwn(absorbed, 'waitReason')).toBe(false);
    expect(Object.hasOwn(absorbed, 'waitStreak')).toBe(false);
    let woken = 0;
    subscribeBoardTasks(() => { woken++; });
    setBoardTasks([task('a'), task('b', { text: 'renamed' })]);
    expect(woken).toBe(0);
    expect(getBoardTasks()[1]).toBe(absorbed);
  });

  test('a status that moved and a new card are written, and owe the other rows a read', () => {
    setBoardTasks([task('a')]);
    expect(applyBoardFrame(updated(task('a', { status: 'done' })))).toBe('moved');
    expect(applyBoardFrame({ type: 'task:created', task: task('n') })).toBe('moved');
    expect(getBoardTasks().map((t) => [t.id, t.status])).toEqual([['a', 'done'], ['n', 'todo']]);
  });

  test('a deletion takes the whole subtree out, an archived card leaves', () => {
    setBoardTasks([task('a'), task('b'), task('c')]);
    applyBoardFrame({ type: 'task:deleted', taskId: 'a', taskIds: ['a', 'b'] });
    expect(getBoardTasks().map((t) => t.id)).toEqual(['c']);
    applyBoardFrame(updated(task('c', { archived: true })));
    expect(getBoardTasks()).toHaveLength(0);
  });

  test('a new step and an unknown closed card get no row', () => {
    setBoardTasks([task('a')]);
    applyBoardFrame(updated(task('step', { parentTaskId: 'a' })));
    applyBoardFrame(updated(task('old', { status: 'done' })));
    expect(getBoardTasks().map((t) => t.id)).toEqual(['a']);
  });

  test('a row that gained a parent, or a frame with no card, can only be read', () => {
    setBoardTasks([task('a')]);
    expect(applyBoardFrame(updated(task('a', { parentTaskId: 'p1' })))).toBe('read');
    expect(applyBoardFrame({ type: 'task:updated' })).toBe('read');
    expect(getBoardTasks()[0].parentTaskId ?? null).toBeNull();
  });
});

describe('one owner of the feed, N askers', () => {
  test('without an owner the request is a no-op, not a throw', () => {
    expect(() => requestBoardTasksRefresh()).not.toThrow();
  });

  test('the request reaches the owner', () => {
    let reads = 0;
    setBoardTasksRefresher(() => { reads++; });
    requestBoardTasksRefresh();
    requestBoardTasksRefresh();
    expect(reads).toBe(2);
  });

  test('an owner that unmounts LATE does not unhook the one that replaced it', () => {
    // Sotto StrictMode (e a ogni rimonta) il montaggio del nuovo arriva prima
    // dello smontaggio del vecchio: se la disiscrizione fosse incondizionata
    // lascerebbe lo store senza proprietario, e ogni richiesta cadrebbe nel
    // vuoto senza che nulla lo dica.
    let vecchio = 0;
    let nuovo = 0;
    const oldUnhook = setBoardTasksRefresher(() => { vecchio++; });
    setBoardTasksRefresher(() => { nuovo++; });
    oldUnhook();
    requestBoardTasksRefresh();
    expect([vecchio, nuovo]).toEqual([0, 1]);
  });
});

describe('the card another one waits on (FEEDCOST-07)', () => {
  test('a frame of a blocker with no row rewrites the waiting card', () => {
    const blockedBy = { id: 'step', text: 'the step', status: 'in_progress' as const, archived: false };
    setBoardTasks([task('a', { blockedByTaskId: 'step', blockedBy })]);
    const effect = applyBoardFrame(updated(task('step', { text: 'the step', status: 'done', parentTaskId: 'epic' })));
    expect(effect).toBe('moved');
    expect(getBoardTasks().map((t) => t.id)).toEqual(['a']);
    expect(getBoardTasks()[0]!.blockedBy).toEqual({ ...blockedBy, status: 'done' });
  });

  test('closing a card that waits is read at once: its blocker counts it', () => {
    setBoardTasks([task('a', { waitingOnCount: 1 }), task('b', { status: 'todo', blockedByTaskId: 'a' })]);
    expect(applyBoardFrame(updated(task('b', { status: 'done', blockedByTaskId: 'a' })))).toBe('read');
  });

  test('closing a waiting step with no row is read at once', () => {
    setBoardTasks([task('a', { waitingOnCount: 1 })]);
    expect(applyBoardFrame(updated(task('step', { status: 'done', parentTaskId: 'epic', blockedByTaskId: 'a' })))).toBe('read');
  });

  test('an edit that leaves the links as they were reads nothing', () => {
    setBoardTasks([task('a', { waitingOnCount: 1 }), task('b', { status: 'todo', blockedByTaskId: 'a' })]);
    expect(applyBoardFrame(updated(task('b', { status: 'todo', text: 'new', blockedByTaskId: 'a' })))).toBe('plain');
  });

  test('a blocker that leaves the board is read at once', () => {
    setBoardTasks([task('a', { blockedByTaskId: 'step' })]);
    expect(applyBoardFrame({ type: 'task:deleted', taskId: 'step' })).toBe('read');
  });
});

describe('the steps of a card on the board (FEEDCOST-07)', () => {
  const step = (over: Partial<BoardTask> = {}) => task('step', { parentTaskId: 'a', ...over });
  const parent = (subtaskCount: number, subtaskDoneCount: number) => setBoardTasks([task('a', { subtaskCount, subtaskDoneCount })]);

  test('a new step is read at once, the first and the following ones', () => {
    parent(0, 0);
    expect(applyBoardFrame({ type: 'task:created', task: step() })).toBe('read');
    parent(2, 1);
    expect(applyBoardFrame({ type: 'task:created', task: step() })).toBe('read');
    expect(getBoardTasks().map((t) => t.id)).toEqual(['a']);
  });

  test('a step that closes, reopens or is deleted is read at once', () => {
    parent(2, 1);
    expect(applyBoardFrame(updated(step({ status: 'done' })))).toBe('read');
    parent(2, 2);
    expect(applyBoardFrame(updated(step({ status: 'todo' })))).toBe('read');
    expect(applyBoardFrame({ type: 'task:deleted', taskId: 'step' })).toBe('read');
  });

  test('a step at work, or one of a card not on this board, reads nothing at once', () => {
    parent(2, 1);
    expect(applyBoardFrame(updated(step({ status: 'in_progress' })))).toBe('moved');
    parent(2, 2);
    expect(applyBoardFrame(updated(step({ status: 'done' })))).toBe('moved');
    expect(applyBoardFrame({ type: 'task:created', task: step({ parentTaskId: 'elsewhere' }) })).toBe('moved');
  });
});
