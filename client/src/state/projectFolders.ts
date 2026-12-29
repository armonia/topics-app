/**
 * Every folder a project row answers for: its own, and the working copies that
 * a chat, an open tab or a saved tab record puts under it.
 */
import type { Topic } from '../types';
import { getProjectPathFromPaneId, projectPanesLocalKey } from './pane/adapters';
import { getProjectRoots, isInProject } from './projectRoots';

export function projectFolders(projectPath: string, topics: readonly Topic[], openPaneIds: readonly string[] = []): Set<string> {
  const folders = new Set([projectPath]);
  const add = (folder: string | null | undefined) => {
    if (folder && isInProject(folder, projectPath)) folders.add(folder);
  };
  for (const topic of topics) add(topic.projectPath);
  for (const id of openPaneIds) add(getProjectPathFromPaneId(id));
  for (const [folder, root] of Object.entries(getProjectRoots().roots)) {
    // Only those with a record: a repository can have hundreds of old copies.
    if (root === projectPath && localStorage.getItem(projectPanesLocalKey(folder)) !== null) folders.add(folder);
  }
  return folders;
}
