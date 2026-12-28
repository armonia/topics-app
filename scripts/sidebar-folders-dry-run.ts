/**
 * Lists the projects the sidebar-folders migration would turn into folders, on a
 * COPY of the database. Reads only.
 *
 *   bun run scripts/sidebar-folders-dry-run.ts <copy-of-topics.db>
 */
import { Database } from "bun:sqlite";
import { findContainerProjects } from "../server/services/sidebar-folder-migration";

const file = process.argv[2];
if (!file) {
  console.error("usage: bun run scripts/sidebar-folders-dry-run.ts <copy-of-topics.db>");
  process.exit(1);
}
const db = new Database(file, { readonly: true });
const containers = findContainerProjects(db);
console.log(`${containers.length} project(s) would become folders.`);
for (const c of containers) {
  console.log(`\n${c.name}  (${c.path})`);
  for (const child of c.children) console.log(`  - ${child.name}  (${child.path})`);
}
