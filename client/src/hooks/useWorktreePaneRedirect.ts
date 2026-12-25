/**
 * A project tab open on a worktree becomes the tab of its project, with its
 * inner tabs (`adoptWorktreeTabs`), and a pin on the folder moves to the
 * project. Catches what was open before the roots were known: restored
 * layouts, other devices, old pins.
 */
import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { adoptWorktreeTabs } from '../components/Layout/hooks/adoptWorktreeTabs';
import { createPaneId, getProjectPathFromPaneId } from '../state/pane/adapters';
import { usePaneStore } from '../state/pane/store';
import { projectRootOf, useProjectRoots } from '../state/projectRoots';

export function useWorktreePaneRedirect(args: {
  openPanels: string[];
  setOpenPanels: Dispatch<SetStateAction<string[]>>;
  focusedPanelId: string | null;
  setFocusedPanelId: (id: string) => void;
  register: (projectPaneId: string, projectPath: string) => void;
}): void {
  const { openPanels, setOpenPanels, focusedPanelId, setFocusedPanelId, register } = args;
  const roots = useProjectRoots();

  useEffect(() => {
    const moved = new Map<string, string>();
    for (const id of openPanels) {
      const folder = getProjectPathFromPaneId(id);
      if (!folder) continue;
      const root = projectRootOf(folder);
      if (root === folder) continue;
      const target = createPaneId('project', root);
      adoptWorktreeTabs(folder, root);
      register(target, root);
      moved.set(id, target);
    }
    if (moved.size === 0) return;
    setOpenPanels((prev) => [...new Set(prev.map((id) => moved.get(id) ?? id))]);
    for (const id of moved.keys()) usePaneStore.getState().dispatch({ type: 'PURGE_ORPHAN_PANE', payload: { id } });
    const focusTarget = focusedPanelId ? moved.get(focusedPanelId) : undefined;
    if (focusTarget) setFocusedPanelId(focusTarget);
  }, [roots, openPanels, focusedPanelId, setOpenPanels, setFocusedPanelId, register]);
}

/** A pending request to a project window: one that names a worktree is for its project's window. */
export function useProjectRequest<T extends { projectPath: string }>(): [T | null, Dispatch<SetStateAction<T | null>>] {
  const [request, setRequest] = useState<T | null>(null);
  const ask = useCallback((value: SetStateAction<T | null>) => {
    setRequest(typeof value === 'function' ? value : value && { ...value, projectPath: projectRootOf(value.projectPath) });
  }, []);
  return [request, ask];
}
