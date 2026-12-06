/**
 * Cards that cannot move today: a wake or scheduled time past a day, or a
 * blocker that is still open. They stay in their column, visible, but sink to
 * the foot of it, where their chip says why. A pure view order: nothing about
 * status, dispatch or data changes.
 */
import type { BoardTask, TaskStatus } from '../../lib/board';

/** A wake or schedule further away than this counts as «later». */
const LATER_HOURS = 24;

/** The columns where a card waits to start; later columns hold work that already moved. */
const WAITING_STATUSES: ReadonlySet<TaskStatus> = new Set(['backlog', 'todo']);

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
  now: number,
): boolean {
  if (!WAITING_STATUSES.has(task.status)) return false;
  if (blockerIsOpen(task, byId)) return true;
  const limit = now + LATER_HOURS * 3_600_000;
  for (const at of [task.wakeAt, task.scheduled?.at]) {
    if (!at) continue;
    const t = Date.parse(at);
    if (Number.isFinite(t) && t > limit) return true;
  }
  return false;
}

/** The same cards, the deferred ones moved to the foot; the order inside each group is kept. */
export function deferredToFoot<T extends Deferrable>(
  tasks: readonly T[],
  byId: ReadonlyMap<string, Pick<BoardTask, 'status' | 'archived'>>,
  now: number,
): T[] {
  const active: T[] = [];
  const later: T[] = [];
  for (const t of tasks) (isDeferred(t, byId, now) ? later : active).push(t);
  return later.length === 0 ? (tasks as T[]) : [...active, ...later];
}
