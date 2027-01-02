/** What the menus and the drag do with folders: every move answers with a toast that undoes it. */
import { useCallback, useMemo } from 'react';
import { useT } from './useT';
import { useToast } from '../components/Shared/Toast';
import { errMessage } from '../lib/errMessage';
import { openFolderDialog, type FolderLogo } from '../lib/folderDialog';
import { getProjectLabel } from '../lib/projectLabel';
import { getProjectPaths } from '../state/archivedProjects';
import {
  createSidebarFolder,
  deleteSidebarFolder,
  getSidebarFolders,
  storedFolderRef,
  moveInSidebarFolders,
} from '../lib/sidebarFoldersStore';
import { patchSidebarFolder } from '../lib/sidebarFoldersStore';
import {
  folderEntries,
  folderOfEntry,
  folderPath,
  isFolderRef,
  MAX_FOLDER_DEPTH,
  nextEntry,
  projectItemKey,
  type FolderEntryRef,
  type SidebarFolderTree,
} from '../../../shared/sidebar-folders';

const UNDO_MS = 8000;

/** True when the move would leave everything where it is. */
function stays(ref: FolderEntryRef, folderId: string | null, before: FolderEntryRef | null): boolean {
  const tree = getSidebarFolders();
  if (folderOfEntry(tree, ref) !== folderId) return false;
  // An unfiled row has no stored place on the first level.
  if (folderId === null && !isFolderRef(ref)) return true;
  const next = nextEntry(tree, ref);
  const order = folderEntries(tree, folderId);
  const same = (a: FolderEntryRef | null, b: FolderEntryRef | null) => JSON.stringify(a) === JSON.stringify(b);
  return same(before, ref) || same(before, next) || (before === null && same(order[order.length - 1]?.ref ?? null, ref));
}

/** The rows a folder holds, those of the folders inside it included. */
function itemsUnder(tree: SidebarFolderTree, id: string): string[] {
  return tree.items.filter((i) => folderPath(tree.folders, i.folderId).some((f) => f.id === id)).map((i) => i.key);
}

/** The registered projects among those rows. */
function logosOf(keys: readonly string[]): FolderLogo[] {
  return Object.entries(getProjectPaths())
    .filter(([, path]) => keys.includes(projectItemKey(path)))
    .map(([id, path]) => ({ id, path, name: getProjectLabel(path) }));
}

export function useFolderActions() {
  const tr = useT();
  const toast = useToast();
  const failed = useCallback((err: unknown) => { toast.error(tr('folders.failed', { why: errMessage(err) })); }, [toast, tr]);
  const undoable = useCallback((message: string, undo: () => Promise<unknown>) => {
    toast.success(message, UNDO_MS, { label: tr('sidebar.undo'), onClick: () => { undo().catch(failed); } });
  }, [toast, tr, failed]);

  return useMemo(() => {
    const move = (ref: FolderEntryRef, folderId: string | null, before: FolderEntryRef | null = null) => {
      if (stays(ref, folderId, before)) return;
      const tree = getSidebarFolders();
      const from = folderOfEntry(tree, ref);
      const next = from === null && !isFolderRef(ref) ? null : nextEntry(tree, ref);
      const to = folderId === null ? tr('folders.firstLevel') : tree.folders.find((f) => f.id === folderId)?.name ?? '';
      // Resolved before the write: after it the parent may stand for nobody.
      const [moved, at, back] = [ref, before, next].map((r) => r && storedFolderRef(r));
      moveInSidebarFolders(moved!, folderId, at)
        .then(() => undoable(tr('folders.moved', { to }), () => moveInSidebarFolders(moved!, from, back)))
        .catch(failed);
    };

    /** A new folder holding `ref`: inside the folder the row is in, or beside it where a third level would start. */
    const newFolderWith = (ref: FolderEntryRef) => {
      const tree = getSidebarFolders();
      const from = folderOfEntry(tree, ref);
      const above = folderPath(tree.folders, from);
      const holds = !isFolderRef(ref);
      // For a folder row the new one goes inside it; for a project or chat it takes the row.
      const parentId = holds ? (above.length < MAX_FOLDER_DEPTH ? from : above[above.length - 2]?.id ?? null) : ref.folder;
      openFolderDialog({
        title: tr('folders.new'),
        name: '',
        // Grey until the person picks one (TOPIC-FOLDER-04).
        color: null,
        icon: null,
        logos: holds ? logosOf([ref.item]) : [],
        submit: ({ name, color, icon }) => {
          const after = holds && from !== null ? nextEntry(tree, ref) : null;
          const next = after && storedFolderRef(after);
          const stored = storedFolderRef(ref);
          createSidebarFolder({ name, parentId, ...('item' in stored ? { items: [stored.item] } : {}) })
            .then(async (id) => {
              if (color || icon) await patchSidebarFolder(id, { color, icon });
              undoable(tr('folders.created', { name }), async () => {
                if (holds) await moveInSidebarFolders(stored, from, next);
                await deleteSidebarFolder(id);
              });
            })
            .catch(failed);
        },
      });
    };

    const edit = (id: string) => {
      const folder = getSidebarFolders().folders.find((f) => f.id === id);
      if (!folder) return;
      openFolderDialog({
        title: tr('folders.edit'),
        name: folder.name,
        color: folder.color,
        icon: folder.icon,
        logos: logosOf(itemsUnder(getSidebarFolders(), id)),
        submit: (answer) => { patchSidebarFolder(id, answer).catch(failed); },
      });
    };

    const setOpen = (id: string, open: boolean) => { patchSidebarFolder(id, { open }).catch(failed); };
    const remove = (id: string) => { deleteSidebarFolder(id).catch(failed); };

    return { move, newFolderWith, edit, setOpen, remove };
  }, [tr, failed, undoable]);
}
