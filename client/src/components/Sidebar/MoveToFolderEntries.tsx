/**
 * «New folder» and «Move to…» in the menu of a project, a chat with no project
 * or a folder. No drag needed, so it works on a phone.
 */
import { useState } from 'react';
import { Folder, FolderInput, FolderPlus } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useFolderActions } from '../../hooks/useFolderActions';
import { useSidebarFolders } from '../../lib/sidebarFoldersStore';
import { POPOVER_DIVIDER } from '../../lib/popoverStyles';
import {
  folderEntries,
  folderOfEntry,
  isFolderRef,
  refuseFolderParent,
  type FolderEntryRef,
  type SidebarFolder,
  type SidebarFolderTree,
} from '../../../../shared/sidebar-folders';
import { RowMenuItem } from './RowMenuItem';

/** Every folder in the person's order, with its level. */
function listed(tree: SidebarFolderTree, parentId: string | null = null, level = 0): { folder: SidebarFolder; level: number }[] {
  return folderEntries(tree, parentId).flatMap(({ ref }) => {
    const folder = isFolderRef(ref) ? tree.folders.find((f) => f.id === ref.folder) : undefined;
    return folder ? [{ folder, level }, ...listed(tree, folder.id, level + 1)] : [];
  });
}

export function MoveToFolderEntries({ entry, onDone, moveLabel }: { entry: FolderEntryRef; onDone: () => void; /** A chat's menu already moves it between projects: this one says which move it is. */ moveLabel?: string }) {
  const tr = useT();
  const tree = useSidebarFolders();
  const { move, newFolderWith } = useFolderActions();
  const [picking, setPicking] = useState(false);
  const current = folderOfEntry(tree, entry);
  const fits = (id: string | null) => !isFolderRef(entry) || refuseFolderParent(tree.folders, entry.folder, id) === null;
  const targets = listed(tree).filter(({ folder }) => folder.id !== current && fits(folder.id));
  // A folder gets a folder inside it, which the last level cannot.
  const canNew = !isFolderRef(entry) || refuseFolderParent(tree.folders, null, entry.folder) === null;
  const pick = (id: string | null) => { move(entry, id); onDone(); };

  return (
    <>
      {canNew && (
        <RowMenuItem icon={FolderPlus} label={tr(isFolderRef(entry) ? 'folders.newInside' : 'folders.new')} testId="folder-new" onClick={() => { onDone(); newFolderWith(entry); }} />
      )}
      {(targets.length > 0 || current !== null) && (
        <RowMenuItem icon={FolderInput} label={moveLabel ?? tr('folders.moveTo')} testId="folder-move" expanded={picking} onClick={() => setPicking((v) => !v)} />
      )}
      {picking && (
        <div className="flex max-h-56 flex-col overflow-y-auto" data-testid="folder-move-choices">
          {current !== null && <RowMenuItem label={tr('folders.firstLevel')} indent={28} onClick={() => pick(null)} />}
          {targets.map(({ folder, level }) => (
            <RowMenuItem
              key={folder.id}
              glyph={<Folder size={13} className="shrink-0 text-app-text-tertiary" style={folder.color ? { color: folder.color } : undefined} />}
              label={folder.name}
              indent={28 + level * 14}
              onClick={() => pick(folder.id)}
            />
          ))}
          <div className={POPOVER_DIVIDER} />
        </div>
      )}
    </>
  );
}
