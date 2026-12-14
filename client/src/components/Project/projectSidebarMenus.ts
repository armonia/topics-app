/**
 * The right-click menus of the project sidebar's section headers (CTXMENU-02),
 * out of `ProjectSidebar.tsx` so the column stays under its size ceiling.
 */
import type { RefObject } from 'react';
import { ChevronDown, ChevronRight, ChevronsDownUp, Copy, FilePlus, FolderPlus, RefreshCw } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useCopyWithToast, useObjectMenu } from '../Shared/ObjectMenu';
import type { FileExplorerHandle } from './FileExplorer';

/** The four commands of the Files header: one list, drawn as its buttons and as its menu. */
export function filesHeaderCommands(explorerRef: RefObject<FileExplorerHandle | null>) {
  return [
    { id: 'new-file', key: 'project.sidebar.newFile', icon: FilePlus, run: () => explorerRef.current?.newFile() },
    { id: 'new-folder', key: 'project.sidebar.newFolder', icon: FolderPlus, run: () => explorerRef.current?.newFolder() },
    { id: 'collapse-all', key: 'project.sidebar.collapseAll', icon: ChevronsDownUp, run: () => explorerRef.current?.collapseAll() },
    { id: 'refresh', key: 'project.sidebar.refresh', icon: RefreshCw, run: () => explorerRef.current?.refresh() },
  ] as const;
}

/** The Git section as an object: the toggle, and the branch it reports, worth copying without opening the panel. */
export function useGitSectionMenu(expanded: boolean, onToggle: () => void, branch: string | undefined) {
  const tr = useT();
  const copy = useCopyWithToast();
  return useObjectMenu({
    label: 'Git',
    testId: 'project-sidebar-git-menu',
    items: [
      { id: expanded ? 'collapse' : 'expand', label: tr(expanded ? 'objectMenu.collapse' : 'objectMenu.expand'), icon: expanded ? ChevronRight : ChevronDown, run: onToggle },
      !!branch && { id: 'copy-branch', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(branch), separated: true },
    ],
  });
}

/** The Files header: the toggle, then (while open, when the explorer is mounted) the header's own commands. */
export function useFilesHeaderMenu(open: boolean, onToggle: () => void, explorerRef: RefObject<FileExplorerHandle | null>) {
  const tr = useT();
  return useObjectMenu({
    label: tr('project.sidebar.files'),
    testId: 'project-sidebar-files-menu',
    items: [
      { id: open ? 'collapse' : 'expand', label: tr(open ? 'objectMenu.collapse' : 'objectMenu.expand'), icon: open ? ChevronRight : ChevronDown, run: onToggle },
      ...(open ? filesHeaderCommands(explorerRef).map((c, i) => ({ id: c.id, label: tr(c.key), icon: c.icon, run: c.run, separated: i === 0 })) : []),
    ],
  });
}
