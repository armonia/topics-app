/**
 * The way back from the conversion of the container projects, from the copy the
 * `…-sidebar-folders.sql` migration takes before it: the projects get their
 * parent and archived flag back, the pins and the open windows their saved
 * value, and the folders are emptied. Run with the server stopped
 * (`scripts/sidebar-folders-restore.ts`).
 */
import type { Database } from "bun:sqlite";

export function restoreSidebarFolders(db: Database): { projects: number; records: number } {
  return db.transaction(() => {
    const projects = db.run(
      `UPDATE projects SET archived = b.archived, parent_id = b.parent_id, merge_mode = b.merge_mode
         FROM sidebar_folders_backup_projects AS b
        WHERE projects.id = b.id
          AND (projects.archived IS NOT b.archived OR projects.parent_id IS NOT b.parent_id OR projects.merge_mode IS NOT b.merge_mode)`,
    ).changes;
    const saved = db.query(
      "SELECT key, value FROM sidebar_folders_backup_ui_state WHERE key IN ('sidebar-state', 'pane-store-v2')",
    ).all() as { key: string; value: string }[];
    let { seq } = db.query("SELECT COALESCE(MAX(server_seq), 0) AS seq FROM ui_state").get() as { seq: number };
    for (const row of saved) {
      db.run("UPDATE ui_state SET value = ?, server_seq = ?, updated_at = datetime('now') WHERE key = ?", [row.value, ++seq, row.key]);
    }
    db.run("DELETE FROM sidebar_folder_items");
    db.run("DELETE FROM sidebar_folders");
    return { projects, records: saved.length };
  })();
}
