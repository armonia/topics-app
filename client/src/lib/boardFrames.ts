/**
 * The `task:*` frames applied to the rows a board holds (FEEDCOST-07).
 *
 * A frame carries the whole card, built by the same code as the lists, so it is
 * written into the rows instead of having the board read again. What a frame
 * cannot say is what it did to the OTHER rows (a queue reason, a blocker, a
 * parent's step count): `createBoardRepair` reads for that, rarely, and only
 * after a frame came.
 */
import { sameJsonValue } from './sameJsonValue';
import type { BoardTask } from './board';

export interface TaskFrame {
  type?: string;
  projectId?: string;
  task?: BoardTask | null;
  taskId?: string;
  taskIds?: string[];
}

export interface FrameScope {
  /** Does a card of this project belong to these rows? `undefined` = a frame that names none. */
  onBoard: (projectId: string | undefined) => boolean;
  /** These rows are the archive view. */
  archived: boolean;
  /** The fields these rows do not carry, taken off a frame's card. */
  lean: (task: BoardTask) => Partial<BoardTask>;
}

/**
 * `none`: not about these rows. `plain`: written in place. `moved`: written, and
 * other rows may have moved with it. `read`: the frame cannot answer.
 */
export type FrameEffect = 'none' | 'plain' | 'moved' | 'read';

/** The server sends these only while they are true: missing from a whole card, they are over. */
const WHILE_TRUE = ['workSince', 'workHeld', 'openQuestions', 'owedAnswers', 'waitOnPerson', 'unclearUntil'] as const;

export function isTaskFrame(type: string | undefined): boolean {
  return type === 'task:created' || type === 'task:updated' || type === 'task:deleted';
}

/**
 * A row carries a copy of the card it waits on (`blockedBy`), and that card may
 * have no row of its own (a step, another board): its frame rewrites the copy,
 * so the «waiting on» chip goes out at once.
 */
function withBlocker(rows: readonly BoardTask[], card: BoardTask): readonly BoardTask[] {
  const ref = { id: card.id, text: card.text, status: card.status, archived: !!card.archived };
  let next: BoardTask[] | null = null;
  rows.forEach((row, i) => {
    if (row.blockedByTaskId !== card.id || sameJsonValue(row.blockedBy, ref)) return;
    next ??= rows.slice();
    next[i] = { ...row, blockedBy: ref };
  });
  return next ?? rows;
}

/** The cards a card comes after: the single link, and the chain where the server sends it. */
function blockerIds(card: BoardTask): string[] {
  const ids = [card.blockedByTaskId, ...(card.blockers ?? []).map((b) => b.id)];
  return [...new Set(ids.filter((id): id is string => !!id))].sort();
}

/**
 * Does a step's frame say something its parent's row does not count yet? The
 * parent has no frame of its own when a step is born or closes, and its card
 * asks for the steps when its counts change. A count that already agrees reads nothing.
 */
function stepsMoved(parent: BoardTask | undefined, step: BoardTask, type: string | undefined): boolean {
  if (!parent) return false;
  if (type === 'task:created') return true;
  const allDone = (parent.subtaskDoneCount ?? 0) >= (parent.subtaskCount ?? 0);
  return allDone !== (step.status === 'done' || !!step.archived);
}

/**
 * Did the frame change what the card at the OTHER end of a link says (how many
 * wait for it, its chain, its steps)? A frame carries one card only, so that takes a read.
 */
function otherEndMoved(rows: readonly BoardTask[], frame: TaskFrame, scope: FrameScope): boolean {
  const held = (id: string) => rows.find((row) => row.id === id);
  if (frame.type === 'task:deleted') {
    const gone = frame.taskIds ?? (frame.taskId ? [frame.taskId] : []);
    // Ids with no row may be a step, and the frame does not say whose. A card
    // that leaves takes its own steps along: nobody else counted them.
    if (gone.length > 0 && scope.onBoard(frame.projectId) && !gone.some(held) && rows.some((row) => row.subtaskCount > 0)) return true;
    return gone.some((id) => { const row = held(id); return !!row && blockerIds(row).some((b) => !!held(b)); });
  }
  const card = frame.task;
  if (!card || typeof card.id !== 'string') return false;
  const stale = (copy: { id: string; status: string; archived: boolean }) =>
    copy.id === card.id && (copy.status !== card.status || copy.archived !== !!card.archived);
  if (rows.some((row) => row.blockers?.some(stale))) return true;
  const settled = (c: BoardTask) => c.status === 'done' || !!c.archived;
  const row = held(card.id);
  if (row) {
    const before = blockerIds(row);
    const after = blockerIds(card);
    if (settled(row) === settled(card) && sameJsonValue(before, after)) return false;
    return before.length + after.length > 0;
  }
  if (card.parentTaskId && stepsMoved(held(card.parentTaskId), card, frame.type)) return true;
  // No row of its own (a step, another board): a new link, or one that just stopped counting.
  return blockerIds(card).some((id) => {
    const blocker = held(id);
    return !!blocker && (frame.type === 'task:created' || (settled(card) && blocker.waitingOnCount > 0));
  });
}

export function applyTaskFrame(
  rows: readonly BoardTask[],
  frame: TaskFrame,
  scope: FrameScope,
): { rows: readonly BoardTask[]; effect: FrameEffect } {
  const card = frame.type === 'task:deleted' ? null : frame.task;
  const held = card && typeof card.id === 'string' ? withBlocker(rows, card) : rows;
  const out = applyToRows(held, frame, scope);
  if (otherEndMoved(rows, frame, scope)) return { rows: out.rows, effect: 'read' };
  if (held === rows) return out;
  return { rows: out.rows, effect: out.effect === 'read' ? 'read' : 'moved' };
}

function applyToRows(
  rows: readonly BoardTask[],
  frame: TaskFrame,
  scope: FrameScope,
): { rows: readonly BoardTask[]; effect: FrameEffect } {
  const same = (effect: FrameEffect) => ({ rows, effect });
  if (frame.type === 'task:deleted') {
    const gone = new Set(frame.taskIds ?? (frame.taskId ? [frame.taskId] : []));
    if (gone.size === 0) return same('read');
    // A card leaving the board enters the archive, and the frame does not carry it.
    if (scope.archived) return same(scope.onBoard(frame.projectId) ? 'read' : 'none');
    const left = rows.filter((row) => !gone.has(row.id));
    // Deleted or archived, the frame does not say which: a card waiting on it reads.
    if (left.some((row) => row.blockedByTaskId && gone.has(row.blockedByTaskId))) return { rows: left, effect: 'read' };
    if (left.length !== rows.length) return { rows: left, effect: 'moved' };
    return same(scope.onBoard(frame.projectId) ? 'moved' : 'none');
  }

  const task = frame.task;
  if (!task || typeof task.id !== 'string') return same(scope.onBoard(frame.projectId) ? 'read' : 'none');
  const i = rows.findIndex((row) => row.id === task.id);
  if (!scope.onBoard(task.projectId) || !!task.archived !== scope.archived) {
    return i < 0 ? same('none') : { rows: rows.filter((_, at) => at !== i), effect: 'moved' };
  }
  if (i < 0) {
    // A step is its parent's, and a closed card nobody holds is past the cap: neither gets a row.
    if (task.parentTaskId || (frame.type === 'task:updated' && task.status === 'done')) return same('moved');
    return { rows: [...rows, scope.lean(task) as BoardTask], effect: 'moved' };
  }
  const row = rows[i]!;
  // A card that gained or lost a parent leaves or enters the columns, with its steps.
  if ((row.parentTaskId ?? null) !== (task.parentTaskId ?? null)) return same('read');
  const lean = scope.lean(task);
  const gone = WHILE_TRUE.filter((key) => Object.hasOwn(row, key) && !Object.hasOwn(task, key));
  const changed = gone.length > 0
    || (Object.keys(lean) as (keyof BoardTask)[]).some((key) => !Object.hasOwn(row, key) || !sameJsonValue(row[key], lean[key]));
  if (!changed) return same('plain');
  // A merge and not a replacement: a field this server does not send keeps its value.
  const next = rows.slice();
  next[i] = { ...row, ...lean };
  for (const key of gone) delete next[i]![key];
  return { rows: next, effect: row.status === task.status ? 'plain' : 'moved' };
}

/** How long after the last read a board reads again for the rows no frame carried. */
export const REPAIR_AFTER_MOVE_MS = 120_000;
export const REPAIR_AFTER_PLAIN_MS = 300_000;

export interface BoardRepair {
  /** A frame was applied (or could not be): arm or fire the read it calls for. */
  note: (effect: FrameEffect) => void;
  /** A full read left: nothing is owed any more. */
  sent: () => void;
  dispose: () => void;
}

export function createBoardRepair(read: () => void): BoardRepair {
  let lastRead = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dueAt = Infinity;
  const disarm = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    dueAt = Infinity;
  };
  return {
    note(effect) {
      if (effect === 'none') return;
      const due = effect === 'read' ? 0
        : lastRead + (effect === 'moved' ? REPAIR_AFTER_MOVE_MS : REPAIR_AFTER_PLAIN_MS);
      if (due <= Date.now()) { disarm(); read(); return; }
      if (due >= dueAt) return;
      disarm();
      dueAt = due;
      timer = setTimeout(() => { disarm(); read(); }, due - Date.now());
    },
    sent() { lastRead = Date.now(); disarm(); },
    dispose: disarm,
  };
}
