/**
 * SIDEBAR FOLDERS: a folder is an entity of its own (name, colour, icon, parent,
 * position), with no directory on disk. It holds projects and chats without a
 * project. It is NOT the accorpa link (`shared/project-family.ts`): filing a
 * project never changes which board its cards are on.
 *
 * Pure: the server (`server/services/sidebar-folders.ts`) applies these rules,
 * the client draws the same tree. The Rust server ports them in
 * `native/server-projects/src/folders.rs`.
 */

/** Folder, subfolder, then the project: never a third folder level. */
export const MAX_FOLDER_DEPTH = 2;

export interface SidebarFolder {
  id: string;
  name: string;
  color: string | null;
  icon: string | null;
  parentId: string | null;
  open: boolean;
  /** Shared with the items of the same container: folders and rows mix freely. */
  position: number;
}

export interface SidebarFolderItem {
  /** The sidebar row's id: `project:<path>`, or the id of a chat with no project. */
  key: string;
  folderId: string;
  position: number;
}

export interface SidebarFolderTree {
  folders: SidebarFolder[];
  items: SidebarFolderItem[];
}

export type FolderEntryRef = { folder: string } | { item: string };

export const EMPTY_FOLDER_TREE: SidebarFolderTree = { folders: [], items: [] };

export const projectItemKey = (path: string): string => `project:${path}`;

/** A pinned folder's key in `sidebar-state.pinnedItems`: a shortcut to the folder. */
export const folderPinKey = (id: string): string => `folder:${id}`;
/** The folder a pin key names, or null for the pin of anything else. */
export const folderIdOfPin = (key: string): string | null => (key.startsWith("folder:") ? key.slice("folder:".length) : null);

export const isFolderRef = (ref: FolderEntryRef): ref is { folder: string } => "folder" in ref;

const sameRef = (a: FolderEntryRef, b: FolderEntryRef): boolean =>
  isFolderRef(a) ? isFolderRef(b) && a.folder === b.folder : !isFolderRef(b) && a.item === b.item;

export interface FolderEntry {
  ref: FolderEntryRef;
  position: number;
}

/** What a container holds, in the person's order. The root (`null`) stores folders only. */
export function folderEntries(tree: SidebarFolderTree, folderId: string | null): FolderEntry[] {
  const entries: FolderEntry[] = [
    ...tree.folders.filter((f) => f.parentId === folderId).map((f) => ({ ref: { folder: f.id }, position: f.position })),
    ...(folderId === null ? [] : tree.items.filter((i) => i.folderId === folderId).map((i) => ({ ref: { item: i.key }, position: i.position }))),
  ];
  const keyOf = (ref: FolderEntryRef) => (isFolderRef(ref) ? ref.folder : ref.item);
  return entries.sort((a, b) => a.position - b.position || keyOf(a.ref).localeCompare(keyOf(b.ref)));
}

/** The folders from the top one down to `folderId`; empty for the root or an unknown id. */
export function folderPath(folders: readonly SidebarFolder[], folderId: string | null): SidebarFolder[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const out: SidebarFolder[] = [];
  const seen = new Set<string>();
  for (let at = folderId ? byId.get(folderId) : undefined; at && !seen.has(at.id); at = at.parentId ? byId.get(at.parentId) : undefined) {
    seen.add(at.id);
    out.unshift(at);
  }
  return out;
}

export const folderPathLabel = (folders: readonly SidebarFolder[], folderId: string | null): string =>
  folderPath(folders, folderId).map((f) => f.name).join(" / ");

export type FolderRefusal = "unknown_folder" | "cycle" | "too_deep";

/**
 * Why a folder cannot sit inside `parentId`, or null when it can. `id` is null
 * for a folder that does not exist yet.
 */
export function refuseFolderParent(folders: readonly SidebarFolder[], id: string | null, parentId: string | null): FolderRefusal | null {
  if (id !== null && !folders.some((f) => f.id === id)) return "unknown_folder";
  if (parentId === null) return null;
  if (!folders.some((f) => f.id === parentId)) return "unknown_folder";
  const above = folderPath(folders, parentId);
  if (id !== null && above.some((f) => f.id === id)) return "cycle";
  const height = (at: string, depth: number): number =>
    depth > folders.length ? depth : Math.max(1, ...folders.filter((f) => f.parentId === at).map((f) => 1 + height(f.id, depth + 1)));
  return above.length + (id === null ? 1 : height(id, 0)) > MAX_FOLDER_DEPTH ? "too_deep" : null;
}

/** The folder an entry sits in now; null for the root and for an unfiled row. */
export function folderOfEntry(tree: SidebarFolderTree, ref: FolderEntryRef): string | null {
  return isFolderRef(ref)
    ? tree.folders.find((f) => f.id === ref.folder)?.parentId ?? null
    : tree.items.find((i) => i.key === ref.item)?.folderId ?? null;
}

/** The entry right after `ref` in its container: where an undo puts it back. */
export function nextEntry(tree: SidebarFolderTree, ref: FolderEntryRef): FolderEntryRef | null {
  const entries = folderEntries(tree, folderOfEntry(tree, ref));
  const at = entries.findIndex((e) => sameRef(e.ref, ref));
  return at < 0 ? null : entries[at + 1]?.ref ?? null;
}

/**
 * The tree with `ref` moved into `folderId` (null = first level), before
 * `before` or at the end. An item moved to the first level is unfiled: its place
 * there is the sidebar's own order. Positions of the destination are renumbered.
 */
export function moveEntry(
  tree: SidebarFolderTree,
  ref: FolderEntryRef,
  folderId: string | null,
  before: FolderEntryRef | null = null,
): { tree: SidebarFolderTree } | { refusal: FolderRefusal } {
  if (isFolderRef(ref)) {
    const refusal = refuseFolderParent(tree.folders, ref.folder, folderId);
    if (refusal) return { refusal };
  } else if (folderId !== null && !tree.folders.some((f) => f.id === folderId)) {
    return { refusal: "unknown_folder" };
  }
  const order = folderEntries(tree, folderId).map((e) => e.ref).filter((r) => !sameRef(r, ref));
  const at = before ? order.findIndex((r) => sameRef(r, before)) : -1;
  order.splice(at < 0 ? order.length : at, 0, ref);
  const positionOf = (wanted: FolderEntryRef) => order.findIndex((r) => sameRef(r, wanted));

  const folders = tree.folders.map((f) => {
    const own = { folder: f.id };
    if (isFolderRef(ref) && f.id === ref.folder) return { ...f, parentId: folderId, position: positionOf(own) };
    return f.parentId === folderId ? { ...f, position: positionOf(own) } : f;
  });
  let items = tree.items.map((i) => (i.folderId === folderId ? { ...i, position: positionOf({ item: i.key }) } : i));
  if (!isFolderRef(ref)) {
    items = items.filter((i) => i.key !== ref.item);
    if (folderId !== null) items.push({ key: ref.item, folderId, position: positionOf(ref) });
  }
  return { tree: { folders, items } };
}

/** Deleting a folder: what it held goes one level up, in its place, in its order. Nothing else is deleted. */
export function removeFolder(tree: SidebarFolderTree, id: string): SidebarFolderTree {
  const folder = tree.folders.find((f) => f.id === id);
  if (!folder) return tree;
  const parent = folder.parentId;
  const inside = folderEntries(tree, id).map((e) => e.ref);
  const order = folderEntries(tree, parent).flatMap((e) =>
    isFolderRef(e.ref) && e.ref.folder === id ? inside.filter((r) => parent !== null || isFolderRef(r)) : [e.ref],
  );
  const positionOf = (wanted: FolderEntryRef) => order.findIndex((r) => sameRef(r, wanted));
  const folders = tree.folders
    .filter((f) => f.id !== id)
    .map((f) => (f.parentId === id ? { ...f, parentId: parent } : f))
    .map((f) => (f.parentId === parent ? { ...f, position: positionOf({ folder: f.id }) } : f));
  const items = tree.items
    .filter((i) => parent !== null || i.folderId !== id)
    .map((i) => (i.folderId === id ? { ...i, folderId: parent! } : i))
    .map((i) => (i.folderId === parent ? { ...i, position: positionOf({ item: i.key }) } : i));
  return { folders, items };
}
