/**
 * A WINDOW NOBODY IS LOOKING AT DOES NOT RE-READ THE BOARD.
 *
 * `useGlobalBoard` is mounted unconditionally in `App`, and it re-read the
 * whole cross-project feed on every `task:created|updated|deleted` and on every
 * WS reconnect. The board moves because AGENTS move it: a night of eight cards
 * is hundreds of frames, and the feed is a synchronous SQLite read plus 1.6 MB
 * of JSON - per open window, for pixels behind a minimised window or a hidden
 * tab. On Bun's single event loop that read is streaming, WS, PTY and browser
 * panes standing still.
 *
 * The gate is `document.hidden`, and NOT the focus predicate of
 * `isWindowAwake`: an app merely behind another window still shows its board,
 * and a board that quietly stopped updating while you can read it is worse than
 * the cost. What the gate must not do is LOSE the update: the debt is recorded
 * and paid with one read when the window comes back.
 *
 * jsdom is not a dependency of this project (see the header of
 * `test/reactHarness.ts`), so `document` here is the two members the hook
 * actually touches.
 * @covers KANBAN-06
 */
import { describe, expect, test, afterEach, beforeEach, jest } from 'bun:test';
import { createElement, useEffect } from 'react';
import { mount } from '../test/reactHarness';
import { boardApi, type BoardTask } from '../lib/board';
import { dispatchLifecycle } from '../lib/wsFrameBus';
import { __resetBoardTasks, applyBoardFrame, getBoardTasks, getBoardTasksError, hasLoadedBoardTasks, setBoardTasks } from '../lib/boardTasksStore';
import { useGlobalBoard } from './useGlobalBoard';
import type { WSMessage } from '../types';

const realListAll = boardApi.listAll;
let reads = 0;
let listeners: Array<() => void> = [];
let hidden = false;

/** The slice of `document` the hook reads. Restored after each test. */
const fakeDocument = {
  get hidden() { return hidden; },
  addEventListener: (type: string, fn: () => void) => { if (type === 'visibilitychange') listeners.push(fn); },
  removeEventListener: (type: string, fn: () => void) => {
    if (type === 'visibilitychange') listeners = listeners.filter((l) => l !== fn);
  },
};
const realDocument = (globalThis as { document?: unknown }).document;

beforeEach(() => {
  jest.useFakeTimers();
  reads = 0;
  listeners = [];
  hidden = false;
  (globalThis as { document?: unknown }).document = fakeDocument;
  boardApi.listAll = (() => { reads++; return Promise.resolve([] as BoardTask[]); }) as typeof boardApi.listAll;
});

afterEach(() => {
  jest.useRealTimers();
  boardApi.listAll = realListAll;
  if (realDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else (globalThis as { document?: unknown }).document = realDocument;
});

/** Mounts the hook and hands back the WS pump it subscribed to. */
function mountBoard() {
  let emit: ((msg: WSMessage) => void) | null = null;
  const onMessage = (handler: (msg: WSMessage) => void) => {
    emit = handler;
    return () => { emit = null; };
  };
  const Probe = (): null => { useGlobalBoard(onMessage); return null; };
  const h = mount(createElement(Probe));
  return {
    taskEvent: () => emit?.({ type: 'task:updated' } as unknown as WSMessage),
    /** A frame with a payload: what the server actually sends. */
    send: (msg: Record<string, unknown>) => emit?.(msg as unknown as WSMessage),
    visibilityChanged: () => { for (const l of [...listeners]) l(); },
    unmount: () => h.unmount(),
  };
}

/** Lets the coalescer's window close, so a pending read would leave. */
function flushCoalescer(): void {
  jest.advanceTimersByTime(500);
}

/**
 * First in the file on purpose: only the module's FIRST socket open is a boot
 * open, every later one is a reconnect and reads fresh anyway.
 * @covers FEEDCOST-07
 */
describe('useGlobalBoard: the boot second read never undoes a frame', () => {
  test('a card born between the socket open and the waiting read stays on the board', async () => {
    const card = (id: string): BoardTask => ({ id, projectId: 'p1', text: id, status: 'review', kanbanOrder: 0, parentTaskId: null }) as unknown as BoardTask;
    const settle = async (): Promise<void> => { for (let i = 0; i < 4; i++) await Promise.resolve(); };
    __resetBoardTasks();
    // The shared window answers with the board of the mount read, the server with today's.
    boardApi.listAll = ((_status?: unknown, read?: { ttlMs: number }) => {
      reads++;
      return Promise.resolve(read ? [card('old')] : [card('old'), card('born')]);
    }) as typeof boardApi.listAll;
    const b = mountBoard();
    await settle();
    dispatchLifecycle('open');
    b.send({ type: 'task:created', projectId: 'p1', task: card('born') });
    expect(getBoardTasks().map((t) => t.id)).toEqual(['old', 'born']);
    flushCoalescer();
    await settle();
    expect(reads).toBe(2);
    expect(getBoardTasks().map((t) => t.id)).toEqual(['old', 'born']);
    b.unmount();
    __resetBoardTasks();
  });
});

describe('useGlobalBoard: the hidden window does not read the feed', () => {
  test('a task:updated on a hidden window costs zero reads', () => {
    const b = mountBoard();
    expect(reads, 'the first read, on mount, is not gated').toBe(1);

    hidden = true;
    b.taskEvent();
    b.taskEvent();
    b.taskEvent();
    flushCoalescer();
    expect(reads, 'a burst of agent moves behind a hidden window').toBe(1);
    b.unmount();
  });

  test('coming back into view pays ONE read for the whole burst', () => {
    const b = mountBoard();
    hidden = true;
    b.taskEvent();
    b.taskEvent();
    flushCoalescer();
    expect(reads).toBe(1);

    hidden = false;
    b.visibilityChanged();
    flushCoalescer();
    expect(reads, 'one read, not one per missed event').toBe(2);

    // And a second visibilitychange with nothing owed reads nothing.
    b.visibilityChanged();
    flushCoalescer();
    expect(reads).toBe(2);
    b.unmount();
  });

  test('a reconnect while hidden is a debt, not a read', () => {
    const b = mountBoard();
    hidden = true;
    dispatchLifecycle('open');
    flushCoalescer();
    expect(reads).toBe(1);

    hidden = false;
    b.visibilityChanged();
    flushCoalescer();
    expect(reads, 'the hole the socket left is filled when somebody looks').toBe(2);
    b.unmount();
  });

  test('with the window in view nothing changed: every event still reads', () => {
    const b = mountBoard();
    b.taskEvent();
    flushCoalescer();
    expect(reads).toBe(2);
    b.taskEvent();
    flushCoalescer();
    expect(reads).toBe(3);
    b.unmount();
  });
});

/**
 * A READ THAT ANSWERS A CHANGE REACHES THE SERVER.
 *
 * `listAll` goes through the app-wide fetch coalescer with a 2 s window, so
 * that the mount read and the first socket-open re-read (~700 ms apart at
 * boot) cost one request. Put on EVERY read, that window handed a `task:*`
 * re-read the answer from before the event: the tail read of a burst — the
 * one whose job is to be later than the last event — got the pre-burst
 * snapshot, and the board stayed behind with nothing left to correct it.
 *
 * What is asserted is the second argument of `listAll`: the boot reads carry
 * the window, the reads that answer an event, a reader's ask or a reconnect
 * carry none.
 * @covers KANBAN-06 BOOT-NET-01
 */
describe('useGlobalBoard: only the boot reads may share the coalescer window', () => {
  let windows: Array<{ ttlMs: number } | undefined> = [];
  beforeEach(() => {
    windows = [];
    boardApi.listAll = ((_status?: unknown, read?: { ttlMs: number }) => {
      reads++;
      windows.push(read);
      return Promise.resolve([] as BoardTask[]);
    }) as typeof boardApi.listAll;
  });

  test('the mount read rides the window; a task:* read does not, nor does the tail of its burst', () => {
    const b = mountBoard();
    expect(windows).toEqual([{ ttlMs: 2000 }]);
    // The mount read opens the coalescer's own 400 ms window: an event inside
    // it would fold into that window's tail. Closed first, so that the burst
    // below is measured as a burst of its own (leading read + one tail).
    flushCoalescer();
    expect(reads).toBe(1);

    b.taskEvent();
    expect(reads, 'the leading read of the burst leaves at once').toBe(2);
    expect(windows[1], 'and it does not ride the window').toBeUndefined();
    b.taskEvent();
    b.taskEvent();
    flushCoalescer();
    expect(reads).toBe(3);
    expect(windows[2], 'the TAIL read: the one that must be later than the last event').toBeUndefined();
    b.unmount();
  });

  test('the debt of a hidden window is paid with a fresh read', () => {
    const b = mountBoard();
    hidden = true;
    b.taskEvent();
    flushCoalescer();
    hidden = false;
    b.visibilityChanged();
    flushCoalescer();
    expect(reads).toBe(2);
    expect(windows[1]).toBeUndefined();
    b.unmount();
  });

  test('a re-open of the socket is a hole: its read does not ride the window', () => {
    const b = mountBoard();
    // The bus counts the opens for the whole life of the module, and the tests
    // above have opened it already: every `open` from here on is a RE-open.
    // (The first open of a page riding the window is what keeps the boot at
    // one read, and BOARD-19 counts that on the real page.)
    dispatchLifecycle('open');
    flushCoalescer();
    expect(reads).toBe(2);
    expect(windows[1], 'the hole the socket left is filled from the server').toBeUndefined();
    b.unmount();
  });
});

/**
 * A FRAME THAT CARRIES ITS ROW IS NOT A REASON TO RE-READ THE FEED.
 *
 * Measured on the live log (2026-09-07, 95 minutes, ONE client): 1194 reads of
 * `/api/all-boards/tasks` against 152 HTTP writes on tasks. The frame carries
 * the row, so it is written in: a status that moved, a creation and a deletion
 * included. What the frame cannot say (the queue reason of the SIBLING cards)
 * is read two minutes after the last read at the soonest.
 * @covers KANBAN-06 FEEDCOST-07
 */
describe('useGlobalBoard: the frame is the answer', () => {
  const row = (id: string, over: Partial<BoardTask> = {}): BoardTask =>
    ({ id, projectId: 'p1', text: id, status: 'todo', kanbanOrder: 0, parentTaskId: null, ...over } as BoardTask);

  /** Lets the mount read land in the store (it resolves on the microtask queue). */
  const settle = async (): Promise<void> => { for (let i = 0; i < 4; i++) await Promise.resolve(); };

  beforeEach(() => {
    __resetBoardTasks();
    boardApi.listAll = (() => { reads++; return Promise.resolve([row('a'), row('b')] as BoardTask[]); }) as typeof boardApi.listAll;
  });
  afterEach(() => { __resetBoardTasks(); });

  test('updates, moves, creations and deletions are written in at no read', async () => {
    const b = mountBoard();
    await settle();
    expect(reads, 'the mount read').toBe(1);

    b.send({ type: 'task:updated', projectId: 'p1', task: row('a', { text: 'agent at work' }) });
    b.send({ type: 'task:updated', projectId: 'p1', task: row('a', { status: 'in_progress' }) });
    b.send({ type: 'task:created', projectId: 'p1', task: row('cc') });
    b.send({ type: 'task:deleted', projectId: 'p1', taskId: 'b' });
    flushCoalescer();
    await settle();
    expect(reads).toBe(1);
    expect(getBoardTasks().map((t) => [t.id, t.status])).toEqual([['a', 'in_progress'], ['cc', 'todo']]);
    b.unmount();
  });

  test('a move owes ONE read, two minutes after the last one', async () => {
    const b = mountBoard();
    await settle();
    b.send({ type: 'task:updated', projectId: 'p1', task: row('a', { status: 'in_progress' }) });
    b.send({ type: 'task:updated', projectId: 'p1', task: row('b', { status: 'review' }) });
    jest.advanceTimersByTime(119_000);
    expect(reads).toBe(1);
    jest.advanceTimersByTime(2_000);
    await settle();
    expect(reads).toBe(2);
    jest.advanceTimersByTime(600_000);
    expect(reads, 'no frame, no further read').toBe(2);
    b.unmount();
  });

  test('a row updated in place owes one read at five minutes', async () => {
    const b = mountBoard();
    await settle();
    b.send({ type: 'task:updated', projectId: 'p1', task: row('a', { text: 'still at work' }) });
    jest.advanceTimersByTime(299_000);
    expect(reads).toBe(1);
    jest.advanceTimersByTime(2_000);
    await settle();
    expect(reads).toBe(2);
    b.unmount();
  });

  test('a frame that changes no column hands App the SAME board', async () => {
    // React bails out of a `useSyncExternalStore` render when the snapshot is
    // the same object (`Object.is`); this harness re-renders on every notice
    // instead, so what is asserted is the identity React compares.
    const box: { board: ReturnType<typeof useGlobalBoard> | null } = { board: null };
    const Probe = (): null => {
      const board = useGlobalBoard();
      useEffect(() => { box.board = board; });
      return null;
    };
    const h = mount(createElement(Probe));
    setBoardTasks([row('a'), row('b')]);
    const shown = box.board;

    // A title and a dispatch chip: the store takes them, the summary does not move.
    applyBoardFrame({ type: 'task:updated', task: row('a', { text: 'agent at work', dispatchState: 'working' } as Partial<BoardTask>) });
    expect(getBoardTasks()[0]!.text).toBe('agent at work');
    expect(box.board, 'App got a new board object for a title').toBe(shown);

    // A card that changed column is a new shape: a new object, the counts move.
    setBoardTasks([row('a', { status: 'done' }), row('b')]);
    expect(box.board).not.toBe(shown);
    expect(box.board!.activeCount).toBe(1);
    h.unmount();
  });

});

/**
 * A FEED THAT DOES NOT ANSWER HAS A NAME, AND IT REACHES THE STORE.
 *
 * The branch was `catch { return null }` followed by "settled": the failure
 * was thrown away at the exact point where it existed, and from there on the
 * cross-project board had no way to tell "the server is not answering" from
 * "there are no tasks". With the seed from the local copy (`boardRowsCache`)
 * the worst case is not even an empty board: it is yesterday's columns, drawn
 * exactly like the ones from a second ago. The project twin (`useBoardFeed`)
 * keeps the rows AND raises the message; this is the half that was missing.
 * @covers KANBAN-06
 */
describe('useGlobalBoard: a failed read is not an empty board', () => {
  const row = (id: string): BoardTask =>
    ({ id, projectId: 'p1', text: id, status: 'todo', kanbanOrder: 0, parentTaskId: null } as BoardTask);
  const settle = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); };

  beforeEach(() => { __resetBoardTasks(); });
  afterEach(() => { __resetBoardTasks(); });

  test('the failure reaches the store as a message, with the rows still there', async () => {
    // The rows the reader already had in hand: on a real device that is the
    // local copy, here it is the store seeded by hand - same starting point.
    setBoardTasks([row('a'), row('b')]);
    boardApi.listAll = (() => { reads++; return Promise.reject(new Error('Load failed')); }) as typeof boardApi.listAll;

    const b = mountBoard();
    await settle();
    expect(reads).toBe(1);
    expect(getBoardTasks().map((t) => t.id), 'the rows stay: vanishing would be worse').toEqual(['a', 'b']);
    expect(hasLoadedBoardTasks(), 'the waiting ring stops anyway').toBe(true);
    expect(getBoardTasksError()).toBe('Load failed');
    b.unmount();
  });

  test('the next read that comes back takes the message down', async () => {
    boardApi.listAll = (() => { reads++; return Promise.reject(new Error('Load failed')); }) as typeof boardApi.listAll;
    const b = mountBoard();
    await settle();
    expect(getBoardTasksError()).toBe('Load failed');

    boardApi.listAll = (() => { reads++; return Promise.resolve([row('a')] as BoardTask[]); }) as typeof boardApi.listAll;
    b.taskEvent();
    flushCoalescer();
    await settle();
    expect(getBoardTasksError(), 'the server answered: there is nothing left to report').toBeNull();
    b.unmount();
  });
});
