/**
 * Cards that cannot move today: a wake or scheduled time past the horizon, or
 * a blocker that is still open. The column keeps them out of its main list and
 * folds them into one quiet row at the bottom. A pure view rule: nothing about
 * status, dispatch or data changes.
 */
import { useSyncExternalStore } from 'react';
import type { BoardTask, TaskStatus } from '../../lib/board';
import { boardStorageKey, writeBoardPreference } from './boardGeometry';

/** Per-board storage key of the horizon, in hours. */
export const BOARD_DEFER_HORIZON_STORAGE_KEY = 'topics.board.deferHorizonHours';
export const DEFAULT_DEFER_HORIZON_HOURS = 24;
/** The choices the row offers; 0 = never fold anything. */
export const DEFER_HORIZON_CHOICES = [0, 6, 24, 72, 168] as const;

/** The columns where a card waits to start; later columns hold work that already moved. */
const FOLDING_STATUSES: ReadonlySet<TaskStatus> = new Set(['backlog', 'todo']);

export function parseDeferHorizon(raw: string | null | undefined): number {
  if (raw == null || raw.trim() === '') return DEFAULT_DEFER_HORIZON_HOURS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DEFER_HORIZON_HOURS;
}

export function readDeferHorizon(boardId: string): number {
  try { return parseDeferHorizon(localStorage.getItem(boardStorageKey(BOARD_DEFER_HORIZON_STORAGE_KEY, boardId))); }
  catch { return DEFAULT_DEFER_HORIZON_HOURS; }
}

/** True for the columns whose cards can fold into the row. */
export function canFoldIn(status: TaskStatus): boolean { return FOLDING_STATUSES.has(status); }

const HORIZON_EVENT = 'topics:board-defer-horizon';

/** Writes the horizon and tells every column of the page, so they all fold the same way. */
export function writeDeferHorizon(boardId: string, hours: number): void {
  writeBoardPreference(boardStorageKey(BOARD_DEFER_HORIZON_STORAGE_KEY, boardId), String(hours));
  window.dispatchEvent(new Event(HORIZON_EVENT));
}

/** The horizon of a board, shared by all its columns. */
export function useDeferHorizon(boardId: string): number {
  return useSyncExternalStore(
    (cb) => {
      window.addEventListener(HORIZON_EVENT, cb);
      window.addEventListener('storage', cb);
      return () => { window.removeEventListener(HORIZON_EVENT, cb); window.removeEventListener('storage', cb); };
    },
    () => readDeferHorizon(boardId),
    () => DEFAULT_DEFER_HORIZON_HOURS,
  );
}

type Deferrable = Pick<BoardTask, 'status' | 'wakeAt' | 'scheduled' | 'blockedByTaskId' | 'blockedBy'>;

/** Open = neither done nor archived. Unknown blocker: the card stays visible, never hidden on a guess. */
function blockerIsOpen(task: Deferrable, byId: ReadonlyMap<string, Pick<BoardTask, 'status' | 'archived'>>): boolean {
  if (!task.blockedByTaskId) return false;
  const known = task.blockedBy ?? byId.get(task.blockedByTaskId);
  if (!known) return false;
  return known.status !== 'done' && !known.archived;
}

export function isDeferred(
  task: Deferrable,
  byId: ReadonlyMap<string, Pick<BoardTask, 'status' | 'archived'>>,
  horizonHours: number,
  now: number,
): boolean {
  if (horizonHours <= 0 || !FOLDING_STATUSES.has(task.status)) return false;
  if (blockerIsOpen(task, byId)) return true;
  const limit = now + horizonHours * 3_600_000;
  for (const at of [task.wakeAt, task.scheduled?.at]) {
    if (!at) continue;
    const t = Date.parse(at);
    if (Number.isFinite(t) && t > limit) return true;
  }
  return false;
}

export function splitDeferred<T extends Deferrable>(
  tasks: readonly T[],
  byId: ReadonlyMap<string, Pick<BoardTask, 'status' | 'archived'>>,
  horizonHours: number,
  now: number,
): { active: T[]; later: T[] } {
  const active: T[] = [];
  const later: T[] = [];
  for (const t of tasks) (isDeferred(t, byId, horizonHours, now) ? later : active).push(t);
  return { active, later };
}
