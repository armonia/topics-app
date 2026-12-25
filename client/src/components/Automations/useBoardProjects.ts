import { useEffect, useState } from 'react';
import { boardApi, type BoardProjectRef } from '../../lib/board';

/** Loads the board projects once; empty until they arrive or when the call fails. */
export function useBoardProjects(): BoardProjectRef[] {
  const [projects, setProjects] = useState<BoardProjectRef[]>([]);
  useEffect(() => {
    let alive = true;
    void boardApi.projects().then((r) => { if (alive) setProjects(r.projects); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  return projects;
}
