/**
 * Keeps `state/projectRoots.ts` current: the server's git answer, the worktrees
 * table and the registered projects, folded together.
 */
import { useEffect, useState } from 'react';
import { projectsApi } from '../lib/api';
import { setProjectRootSources } from '../state/projectRoots';
import { setArchivedProjects, setListedProjects, setProjectPaths, setRegisteredProjects } from '../state/archivedProjects';
import type { Project, Worktree, WSMessage } from '../types';

export function useProjectRootsSync(args: {
  serverRoots: Readonly<Record<string, string>>;
  worktrees: readonly Worktree[];
  workspaceProjects: readonly string[];
  onMessage: (handler: (msg: WSMessage) => void) => () => void;
}): void {
  const { serverRoots, worktrees, workspaceProjects, onMessage } = args;
  const [projects, setProjects] = useState<Project[]>([]);
  const [revision, setRevision] = useState(0);

  useEffect(() => onMessage((msg) => {
    if (msg.type.startsWith('project:')) setRevision((r) => r + 1);
  }), [onMessage]);

  useEffect(() => {
    let alive = true;
    projectsApi.list()
      .then((r) => {
        if (!alive) return;
        setProjects(r.projects ?? []);
        const live = (r.projects ?? []).filter((p) => !p.archived);
        setRegisteredProjects(live.map((p) => p.path));
        setListedProjects(live.filter((p) => p.listed).map((p) => p.path));
        setProjectPaths(Object.fromEntries(live.map((p) => [p.id, p.path])));
      })
      // Without the registry the server's answer and the remembered roots still place the folders.
      .catch((err) => console.warn('[projectRoots] projects unavailable', err));
    projectsApi.list({ archived: true })
      .then((r) => { if (alive) setArchivedProjects((r.projects ?? []).map((p) => p.path)); })
      .catch((err) => console.warn('[projectRoots] archived projects unavailable', err));
    return () => { alive = false; };
  }, [revision]);

  useEffect(() => {
    setProjectRootSources({ serverRoots, worktrees, projects, workspaceProjects });
  }, [serverRoots, worktrees, projects, workspaceProjects]);
}
