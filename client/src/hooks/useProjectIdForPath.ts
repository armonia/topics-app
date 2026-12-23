import { useEffect, useState } from 'react';
import { listProjectRows } from '../lib/projectFamilyApi';

/** The project rows, fetched once per window: a topic names its project by
 *  path, the project's own settings (its default session profile) by id. */
let rows: Promise<Map<string, string>> | null = null;

function projectIds(): Promise<Map<string, string>> {
  rows ??= listProjectRows()
    .then((list) => new Map(list.map((project) => [project.path, project.id])))
    .catch(() => { rows = null; return new Map<string, string>(); });
  return rows;
}

/** The id of the project registered at `path`, or null (no project, or the
 *  list has not answered yet). */
export function useProjectIdForPath(path: string | null | undefined): string | null {
  // Keyed by path: a stale answer for another path reads as null, no reset needed.
  const [found, setFound] = useState<{ path: string; id: string | null } | null>(null);
  useEffect(() => {
    if (!path) return;
    let alive = true;
    void projectIds().then((map) => {
      // A project registered after the list was read: the next mount asks again.
      if (!map.has(path)) rows = null;
      if (alive) setFound({ path, id: map.get(path) ?? null });
    });
    return () => { alive = false; };
  }, [path]);
  return path && found?.path === path ? found.id : null;
}
