/**
 * The one-time turn of the old CONTAINER PROJECTS into sidebar folders, run by
 * the step of `…-sidebar-folders.sql`. Before folders existed, a folder was a
 * project made of an empty directory with the others merged under it.
 *
 * A container is recognised by what it does NOT have: its directory holds only
 * a README.md (so no git), no chat lives in it, no card is on its board, and it
 * has projects under it. It becomes a folder with the same projects and the same
 * visibility, its pin passes to the folder, its window closes and its row is
 * archived. Nothing on disk is touched.
 */
import type { Database } from "bun:sqlite";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { projectIdForPath } from "../../../shared/board-base";
import { projectItemKey } from "../../../shared/sidebar-folders";
import { rewriteContainerRecord, type ConvertedContainer } from "./sidebar-folder-windows";

interface ProjectRow {
  id: string; name: string; path: string; color: string | null; icon: string | null; updated_at: string;
  org_id: string | null; owner_person_id: string | null; incognito: number;
}

export interface ContainerProject extends ProjectRow {
  children: { id: string; name: string; path: string }[];
}

const trimmed = (path: string): string => path.replace(/[\\/]+$/, "");

/** The directory holds a README.md and nothing else (Finder's own file aside). */
function holdsOnlyReadme(path: string): boolean {
  try {
    const entries = readdirSync(path).filter((name) => name !== ".DS_Store");
    return entries.length === 1 && entries[0] === "README.md" && statSync(join(path, "README.md")).isFile();
  } catch {
    return false;
  }
}

export function findContainerProjects(db: Database): ContainerProject[] {
  const candidates = db.query(
    "SELECT id, name, path, color, icon, updated_at, org_id, owner_person_id, incognito FROM projects WHERE archived = 0 AND parent_id IS NULL ORDER BY name COLLATE NOCASE, id",
  ).all() as ProjectRow[];
  const childrenOf = db.prepare("SELECT id, name, path FROM projects WHERE parent_id = ? ORDER BY name COLLATE NOCASE, id");
  const chat = db.prepare("SELECT 1 FROM topics WHERE project_path IN (?, ?) LIMIT 1");
  const card = db.prepare("SELECT 1 FROM tasks WHERE project_id = ? LIMIT 1");
  return candidates.flatMap((row) => {
    // A path stored as something else than text names no directory: left alone.
    if (typeof row.path !== "string") return [];
    const children = childrenOf.all(row.id) as ContainerProject["children"];
    const path = trimmed(row.path);
    if (children.length === 0 || chat.get(row.path, path) || card.get(projectIdForPath(path)) || !holdsOnlyReadme(path)) return [];
    return [{ ...row, children }];
  });
}

/** The pins and the windows of the containers, in every saved record. */
function rewriteUiState(db: Database, containers: readonly ConvertedContainer[]): void {
  const rows = db.query("SELECT key, value FROM ui_state").all() as { key: string; value: string }[];
  let { seq } = db.query("SELECT COALESCE(MAX(server_seq), 0) AS seq FROM ui_state").get() as { seq: number };
  const now = Date.now();
  for (const row of rows) {
    let parsed: unknown;
    try { parsed = JSON.parse(row.value); } catch { continue; }
    if (!rewriteContainerRecord(row.key, parsed, containers, now)) continue;
    db.run("UPDATE ui_state SET value = ?, server_seq = ?, updated_at = datetime('now') WHERE key = ?", [JSON.stringify(parsed), ++seq, row.key]);
  }
}

/** Turns every container into a folder. Returns how many. Runs inside the migration's transaction. */
export function convertContainerProjects(db: Database): number {
  const containers = findContainerProjects(db);
  containers.forEach((container, position) => {
    // The folder takes the project's id and date: the Rust step writes the same rows.
    const folderId = container.id;
    const now = container.updated_at;
    db.run(
      "INSERT INTO sidebar_folders (id, name, color, icon, parent_id, is_open, position, org_id, owner_person_id, incognito, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, 1, ?, ?, ?, ?, ?, ?)",
      [folderId, container.name, container.color, container.icon, position, container.org_id, container.owner_person_id, container.incognito, now, now],
    );
    container.children.forEach((child, at) => {
      db.run("INSERT OR REPLACE INTO sidebar_folder_items (item_key, folder_id, position) VALUES (?, ?, ?)", [projectItemKey(child.path), folderId, at]);
      db.run("UPDATE projects SET parent_id = NULL, merge_mode = 'separa' WHERE id = ?", [child.id]);
    });
    db.run("UPDATE projects SET archived = 1 WHERE id = ?", [container.id]);
  });
  if (containers.length > 0) rewriteUiState(db, containers.map((c) => ({ path: c.path, folderId: c.id })));
  return containers.length;
}
