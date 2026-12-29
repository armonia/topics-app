/**
 * Which live events make the goals read again, and how a burst of them becomes
 * one read. A board of one project ignores the other projects.
 *
 * A frame the tree can be written from (`write`) costs no read: what it cannot
 * say (a signal, a link made through the API, which has no frame) is read at the
 * soonest `repairMs` after the last read (FEEDCOST-08).
 */
import { REPAIR_AFTER_MOVE_MS } from '../../lib/boardFrames';
import type { BoardTask } from '../../lib/board';

export const REREAD_MS = 600;

export function createGoalsRefresh({ projectId, reload, reforecast, write, delay = REREAD_MS, repairMs = REPAIR_AFTER_MOVE_MS }: {
  /** Absent = every board. */
  projectId: string | undefined;
  reload: () => void;
  /** The projects whose forecast changed since the last call. */
  reforecast: (projectIds: Set<string>) => void;
  /** Writes an updated card into what is on screen; `false` = only a read can tell. */
  write?: (task: BoardTask) => boolean;
  delay?: number;
  repairMs?: number;
}) {
  let tasksTimer: ReturnType<typeof setTimeout> | undefined;
  let forecastTimer: ReturnType<typeof setTimeout> | undefined;
  let changed = new Set<string>();
  // The caller reads as it sets this up.
  let lastRead = Date.now();
  let repairTimer: ReturnType<typeof setTimeout> | undefined;
  const read = () => {
    clearTimeout(repairTimer);
    repairTimer = undefined;
    lastRead = Date.now();
    reload();
  };
  return {
    handle(msg: unknown): void {
      const { type, projectId: of, task } = msg as { type?: string; projectId?: string; task?: BoardTask };
      const forecast = type === 'plan:forecast';
      if (!forecast && type !== 'task:created' && type !== 'task:updated' && type !== 'task:deleted') return;
      if (projectId && of && of !== projectId) return;
      if (forecast) {
        changed.add(of ?? projectId ?? '');
        clearTimeout(forecastTimer);
        forecastTimer = setTimeout(() => { const batch = changed; changed = new Set(); reforecast(batch); }, delay);
        return;
      }
      if (type === 'task:updated' && task && write?.(task)) {
        repairTimer ??= setTimeout(read, Math.max(delay, lastRead + repairMs - Date.now()));
        return;
      }
      clearTimeout(tasksTimer);
      tasksTimer = setTimeout(read, delay);
    },
    /** The frames sent while the socket was down are lost: read now. */
    reconnected: read,
    dispose(): void { clearTimeout(tasksTimer); clearTimeout(forecastTimer); clearTimeout(repairTimer); },
  };
}
