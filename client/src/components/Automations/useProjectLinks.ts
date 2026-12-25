/** The jobs and the channels that sit under no project, read once and again after each answer. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { projectLinksApi, type ProjectLinkSubject, type ProjectLinksView } from '../../lib/projectLinks';

export interface ProjectLinksData { view: ProjectLinksView | null; read(): Promise<void>; proposals: number; /** Nothing is proposed, yet something has no project: it is placed by hand. */ byHand: boolean }

/** What has no project yet. `kind` keeps to the channels, on their own page. */
export function useProjectLinks(kind?: ProjectLinkSubject['kind']): ProjectLinksData {
  const [view, setView] = useState<ProjectLinksView | null>(null);
  const alive = useRef(true);
  const read = useCallback(async () => {
    try {
      const next = await projectLinksApi.read();
      if (alive.current) setView(kind ? { ...next, subjects: next.subjects.filter((subject) => subject.kind === kind) } : next);
    } catch { /* an older server or a dropped line: the view goes on without this part */ }
  }, [kind]);
  useEffect(() => {
    alive.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- first read on mount: the state is set after the fetch resolves
    void read();
    return () => { alive.current = false; };
  }, [read]);
  const some = !!view && view.subjects.length > 0 && view.projects.length > 0;
  const proposals = some ? view.subjects.filter((subject) => subject.suggestion).length : 0;
  return { view: some ? view : null, read, proposals, byHand: some && proposals === 0 };
}
