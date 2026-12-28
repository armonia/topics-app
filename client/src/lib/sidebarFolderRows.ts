/**
 * Puts the sidebar's rows into the person's folders (`shared/sidebar-folders.ts`).
 *
 * Pure, like `foldMergedProjects`, and it runs after it: rows in, folders out,
 * plus the rows that stay loose. A filed row is listed even with nothing open.
 * A pinned row stays in its folder too: the pin is a shortcut, not a move.
 */
import { folderEntries, isFolderRef, type SidebarFolder, type SidebarFolderTree } from '../../../shared/sidebar-folders';
import type { SidebarItem } from './buildSidebarItems';

export type FolderRowEntry = { folder: FolderNode } | { item: SidebarItem };

export interface FolderNode {
  folder: SidebarFolder;
  /** 1 for a first-level folder. */
  depth: number;
  entries: FolderRowEntry[];
  /** The rows of this folder and of every folder inside it. */
  items: SidebarItem[];
}

export interface FolderRows {
  roots: FolderNode[];
  /** Ids of every filed row: they are not drawn loose. */
  filed: ReadonlySet<string>;
}

export interface FolderRowDeps {
  /** The row of a filed key that the column has none for; null leaves it out. */
  missing: (key: string) => SidebarItem | null;
  /** A search is on: only rows the column kept, and folders that hold one or are named like it. */
  query?: string;
}

const NONE: FolderRows = { roots: [], filed: new Set() };

/** The rows without the filed ones, at any depth (a filed project may sit inside a merged project's box). */
export function withoutFiled(items: SidebarItem[], filed: ReadonlySet<string>): SidebarItem[] {
  if (filed.size === 0) return items;
  let changed = false;
  const out: SidebarItem[] = [];
  for (const item of items) {
    if (filed.has(item.id)) { changed = true; continue; }
    const children = item.type === 'project' && item.children ? withoutFiled(item.children, filed) : item.children;
    if (children !== item.children) changed = true;
    out.push(children !== item.children ? { ...item, children } : item);
  }
  return changed ? out : items;
}

export function buildFolderRows(items: readonly SidebarItem[], tree: SidebarFolderTree, deps: FolderRowDeps): FolderRows {
  if (tree.folders.length === 0) return NONE;
  const filed = new Set(tree.items.map((i) => i.key));
  const rows = new Map<string, SidebarItem>();
  const collect = (list: readonly SidebarItem[]) => {
    for (const item of list) {
      // The first one found wins: a top-level row over a copy nested in a box.
      if (filed.has(item.id) && !rows.has(item.id)) rows.set(item.id, item);
      if (item.children) collect(item.children);
    }
  };
  collect(items);
  const needle = deps.query?.trim().toLowerCase() ?? '';

  const node = (folder: SidebarFolder, depth: number): FolderNode | null => {
    const named = needle !== '' && folder.name.toLowerCase().includes(needle);
    const entries: FolderRowEntry[] = [];
    const inside: SidebarItem[] = [];
    for (const { ref } of folderEntries(tree, folder.id)) {
      if (isFolderRef(ref)) {
        const child = tree.folders.find((f) => f.id === ref.folder)!;
        const made = node(child, depth + 1);
        if (!made) continue;
        entries.push({ folder: made });
        inside.push(...made.items);
        continue;
      }
      const row = rows.get(ref.item) ?? (needle === '' || named ? deps.missing(ref.item) : null);
      if (!row) continue;
      const placed = row.type === 'project' ? { ...row, inFolder: true, pinOnly: undefined } : row;
      entries.push({ item: placed });
      inside.push(placed);
    }
    if (needle !== '' && !named && entries.length === 0) return null;
    return { folder, depth, entries, items: inside };
  };

  const roots = folderEntries(tree, null).flatMap(({ ref }) => {
    const folder = isFolderRef(ref) ? tree.folders.find((f) => f.id === ref.folder) : undefined;
    const made = folder ? node(folder, 1) : null;
    return made ? [made] : [];
  });
  return { roots, filed };
}
