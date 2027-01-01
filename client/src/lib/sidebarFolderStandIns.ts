/**
 * PROJECT-FILING-01: a parent with no folder is DRAWN where its merged project is
 * filed, so the two stay one row inside the folder. Nothing is stored: separate
 * them and each is where it was.
 */
import { folderEntries, isFolderRef, type SidebarFolderTree } from '../../../shared/sidebar-folders';

export interface DrawnFolders {
  tree: SidebarFolderTree;
  /** Parent row id to the row id of the project whose place it is drawn in. */
  standsFor: ReadonlyMap<string, string>;
}

/** Row ids in the order the column lists them. */
function inColumnOrder(tree: SidebarFolderTree, folderId: string | null): string[] {
  return folderEntries(tree, folderId).flatMap(({ ref }) => (isFolderRef(ref) ? inColumnOrder(tree, ref.folder) : [ref.item]));
}

/** `merged`: child and parent row ids. With two filed children the first one of the column wins. */
export function standInParents(tree: SidebarFolderTree, merged: readonly (readonly [string, string])[]): DrawnFolders {
  const standsFor = new Map<string, string>();
  if (merged.length === 0) return { tree, standsFor };
  const parentOf = new Map(merged);
  const filed = new Set(tree.items.map((i) => i.key));
  for (const key of inColumnOrder(tree, null)) {
    const parent = parentOf.get(key);
    if (parent !== undefined && !filed.has(parent) && !standsFor.has(parent)) standsFor.set(parent, key);
  }
  if (standsFor.size === 0) return { tree, standsFor };
  const parentAt = new Map([...standsFor].map(([parent, child]) => [child, parent]));
  return { tree: { folders: tree.folders, items: tree.items.map((i) => ({ ...i, key: parentAt.get(i.key) ?? i.key })) }, standsFor };
}
