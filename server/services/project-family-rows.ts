/**
 * Reads the `projects` table as `FamilyRow`s for the pure family logic in
 * `shared/project-family.ts`. Tolerant on purpose: a database without the table
 * (a test bench) or without the family columns (a schema older than the accorpa /
 * separa migration) answers with no family, which is the same as "every project
 * stands alone".
 */
import type { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { boardIdOfRow, familyLinks, isMergeMode, type BoardFamilyLink, type FamilyRow } from "../../shared/project-family";

interface RawRow {
  id: string;
  name: string | null;
  path: string;
  archived: number | null;
  parent_id: string | null;
  merge_mode: string | null;
}

export function loadFamilyRows(db: Database): FamilyRow[] {
  let rows: RawRow[];
  try {
    rows = db.query("SELECT id, name, path, archived, parent_id, merge_mode FROM projects").all() as RawRow[];
  } catch {
    // Table or columns missing: nobody has a parent.
    return [];
  }
  return rows.map((r) => ({
    id: r.id,
    name: r.name ?? undefined,
    path: r.path,
    archived: r.archived === 1,
    parentId: r.parent_id ?? null,
    mergeMode: isMergeMode(r.merge_mode) ? r.merge_mode : "accorpa",
  }));
}

/** A folder whose `.git` is a file pointing under `worktrees/` (a submodule points under `modules/`), or no folder at all. */
function isLinkedCheckout(path: string): boolean {
  try {
    if (!statSync(path).isDirectory()) return true;
  } catch {
    return true;
  }
  try {
    const dotGit = join(path, ".git");
    return statSync(dotGit).isFile() && /^gitdir:.*[\\/]worktrees[\\/]/m.test(readFileSync(dotGit, "utf8"));
  } catch {
    return false;
  }
}

/** Board ids of the folder projects whose live parent is gone to the archive. */
export function loadOrphanedMembers(db: Database): string[] {
  const rows = loadFamilyRows(db);
  const archived = new Set(rows.filter((r) => r.archived).map((r) => r.id));
  return rows
    .filter((r) => !r.archived && r.parentId && archived.has(r.parentId) && r.mergeMode === "accorpa" && !isLinkedCheckout(r.path))
    .map(boardIdOfRow);
}

/** The family links the client draws, each saying whether its child is only a checkout. */
export function loadBoardFamilyLinks(db: Database): BoardFamilyLink[] {
  const rows = loadFamilyRows(db);
  const pathOf = new Map(rows.map((r) => [r.id, r.path]));
  return familyLinks(rows).map((l) => ({ ...l, linkedCheckout: isLinkedCheckout(pathOf.get(l.rowId) ?? "") }));
}
