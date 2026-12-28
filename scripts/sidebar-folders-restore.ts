/**
 * Undoes the conversion of the container projects into sidebar folders, from the
 * copy the migration kept in the same database. Stop the server first.
 *
 *   bun run sidebar-folders:restore <path-to-topics.db>
 */
import { Database } from "bun:sqlite";
import { restoreSidebarFolders } from "../server/services/sidebar-folder-restore";

const file = process.argv[2];
if (!file) {
  console.error("usage: bun run sidebar-folders:restore <path-to-topics.db>");
  process.exit(1);
}
const db = new Database(file, { readwrite: true });
const done = restoreSidebarFolders(db);
console.log(`${done.projects} project(s) and ${done.records} saved record(s) restored; the folders are empty.`);
