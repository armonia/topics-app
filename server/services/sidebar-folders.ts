/**
 * Storage of the sidebar folders (`sidebar_folders`, `sidebar_folder_items`).
 * The rules are `shared/sidebar-folders.ts`; this reads the two tables as one
 * tree, applies a change to it and writes back what differs.
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  folderOfEntry,
  moveEntry,
  refuseFolderParent,
  removeFolder,
  type FolderEntryRef,
  type FolderRefusal,
  type SidebarFolderTree,
} from "../../shared/sidebar-folders";

export class FolderRefusedError extends Error {
  constructor(public readonly reason: FolderRefusal) {
    super(`Folder change refused: ${reason}`);
    this.name = "FolderRefusedError";
  }
}

interface FolderRow { id: string; name: string; color: string | null; icon: string | null; parent_id: string | null; is_open: number; position: number }

export interface FolderPatch { name?: string; color?: string | null; icon?: string | null; open?: boolean }

export function loadFolderTree(db: Database): SidebarFolderTree {
  const folders = db.query("SELECT id, name, color, icon, parent_id, is_open, position FROM sidebar_folders ORDER BY position, id").all() as FolderRow[];
  const items = db.query("SELECT item_key, folder_id, position FROM sidebar_folder_items ORDER BY position, item_key").all() as { item_key: string; folder_id: string; position: number }[];
  return {
    folders: folders.map((f) => ({ id: f.id, name: f.name, color: f.color, icon: f.icon, parentId: f.parent_id, open: f.is_open === 1, position: f.position })),
    items: items.map((i) => ({ key: i.item_key, folderId: i.folder_id, position: i.position })),
  };
}

/** Writes the structure of `next` (parents and places), and drops the rows it no longer has. */
function writeStructure(db: Database, prev: SidebarFolderTree, next: SidebarFolderTree): void {
  const now = new Date().toISOString();
  for (const f of next.folders) {
    const was = prev.folders.find((p) => p.id === f.id);
    if (was && was.parentId === f.parentId && was.position === f.position) continue;
    db.run("UPDATE sidebar_folders SET parent_id = ?, position = ?, updated_at = ? WHERE id = ?", [f.parentId, f.position, now, f.id]);
  }
  for (const f of prev.folders) {
    if (!next.folders.some((n) => n.id === f.id)) db.run("DELETE FROM sidebar_folders WHERE id = ?", [f.id]);
  }
  for (const i of prev.items) {
    if (!next.items.some((n) => n.key === i.key)) db.run("DELETE FROM sidebar_folder_items WHERE item_key = ?", [i.key]);
  }
  for (const i of next.items) {
    const was = prev.items.find((p) => p.key === i.key);
    if (was && was.folderId === i.folderId && was.position === i.position) continue;
    db.run("INSERT OR REPLACE INTO sidebar_folder_items (item_key, folder_id, position) VALUES (?, ?, ?)", [i.key, i.folderId, i.position]);
  }
}

export function moveInFolders(db: Database, ref: FolderEntryRef, folderId: string | null, before: FolderEntryRef | null): void {
  db.transaction(() => {
    const tree = loadFolderTree(db);
    const moved = moveEntry(tree, ref, folderId, before);
    if ("refusal" in moved) throw new FolderRefusedError(moved.refusal);
    writeStructure(db, tree, moved.tree);
  })();
}

/** A new folder at the end of `parentId`, holding `items` when given. Returns its id. */
export function createFolder(
  db: Database,
  input: { name: string; parentId: string | null; color: string | null; icon: string | null; items: string[] },
): string {
  const id = randomUUID();
  db.transaction(() => {
    const tree = loadFolderTree(db);
    const refusal = refuseFolderParent(tree.folders, null, input.parentId);
    if (refusal) throw new FolderRefusedError(refusal);
    const now = new Date().toISOString();
    // «New folder» on a filed row: the folder takes the row's place among its siblings.
    const first = input.items[0] === undefined ? null : { item: input.items[0] };
    const takesPlaceOf = first && folderOfEntry(tree, first) === input.parentId && input.parentId !== null ? first : null;
    db.run(
      "INSERT INTO sidebar_folders (id, name, color, icon, parent_id, is_open, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)",
      [id, input.name, input.color, input.icon, input.parentId, now, now],
    );
    const made = loadFolderTree(db);
    const placed = moveEntry(made, { folder: id }, input.parentId, takesPlaceOf);
    if ("refusal" in placed) throw new FolderRefusedError(placed.refusal);
    let next = placed.tree;
    for (const key of input.items) {
      const moved = moveEntry(next, { item: key }, id);
      if ("refusal" in moved) throw new FolderRefusedError(moved.refusal);
      next = moved.tree;
    }
    writeStructure(db, made, next);
  })();
  return id;
}

/** Returns false for an unknown id. */
export function updateFolder(db: Database, id: string, patch: FolderPatch): boolean {
  const was = db.query("SELECT id, name, color, icon, is_open FROM sidebar_folders WHERE id = ?").get(id) as FolderRow | null;
  if (!was) return false;
  db.run("UPDATE sidebar_folders SET name = ?, color = ?, icon = ?, is_open = ?, updated_at = ? WHERE id = ?", [
    patch.name ?? was.name,
    patch.color !== undefined ? patch.color : was.color,
    patch.icon !== undefined ? patch.icon : was.icon,
    patch.open !== undefined ? (patch.open ? 1 : 0) : was.is_open,
    new Date().toISOString(),
    id,
  ]);
  return true;
}

/** Returns false for an unknown id. Projects and chats are never touched. */
export function deleteFolder(db: Database, id: string): boolean {
  return db.transaction(() => {
    const tree = loadFolderTree(db);
    if (!tree.folders.some((f) => f.id === id)) return false;
    writeStructure(db, tree, removeFolder(tree, id));
    return true;
  })();
}
