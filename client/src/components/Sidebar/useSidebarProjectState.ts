/** What the sidebar tree reads about projects, besides their chats. */
import { useEffect, useState } from 'react';
import { subscribeProjectPanes } from '@/state/pane/adapters/projectLayoutSync';
import { useArchivedProjects, useRegisteredProjects } from '../../state/archivedProjects';
import { useAskBeforeArchiveProject } from './useAskBeforeArchiveProject';

export function useSidebarProjectState(
  archiveProject: Parameters<typeof useAskBeforeArchiveProject>[0],
  terminals: Parameters<typeof useAskBeforeArchiveProject>[1],
) {
  // buildSidebarItems reads each project's tab record from localStorage; a
  // record rewritten from the server (another device) must rebuild the tree too.
  const [projectPanesRev, setProjectPanesRev] = useState(0);
  useEffect(() => subscribeProjectPanes(() => setProjectPanesRev((r) => r + 1)), []);
  return {
    projectPanesRev,
    onArchiveProject: useAskBeforeArchiveProject(archiveProject, terminals),
    archivedProjects: useArchivedProjects(),
    registeredProjects: useRegisteredProjects(),
  };
}
