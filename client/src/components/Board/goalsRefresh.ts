/**
 * Which live events make the goals read again, and how a burst of them becomes
 * one read. A board of one project ignores the other projects.
 */
export const REREAD_MS = 600;

export function createGoalsRefresh({ projectId, reload, reforecast, delay = REREAD_MS }: {
  /** Absent = every board. */
  projectId: string | undefined;
  reload: () => void;
  /** The projects whose forecast changed since the last call. */
  reforecast: (projectIds: Set<string>) => void;
  delay?: number;
}) {
  let tasksTimer: ReturnType<typeof setTimeout> | undefined;
  let forecastTimer: ReturnType<typeof setTimeout> | undefined;
  let changed = new Set<string>();
  return {
    handle(msg: unknown): void {
      const { type, projectId: of } = msg as { type?: string; projectId?: string };
      const forecast = type === 'plan:forecast';
      if (!forecast && type !== 'task:created' && type !== 'task:updated' && type !== 'task:deleted') return;
      if (projectId && of && of !== projectId) return;
      if (forecast) {
        changed.add(of ?? projectId ?? '');
        clearTimeout(forecastTimer);
        forecastTimer = setTimeout(() => { const batch = changed; changed = new Set(); reforecast(batch); }, delay);
        return;
      }
      clearTimeout(tasksTimer);
      tasksTimer = setTimeout(reload, delay);
    },
    dispose(): void { clearTimeout(tasksTimer); clearTimeout(forecastTimer); },
  };
}
