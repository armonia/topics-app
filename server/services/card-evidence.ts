/**
 * THE END OF A CARD'S EVIDENCE FOLDER. A comment or a preview holds a PATH, not a copy: before the folder goes,
 * every file the card still points at moves to its attachments and the stored paths follow it. Texts and prompts
 * move there too: they are never thrown away. What is left goes to the Trash.
 */
import type { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import type { MoveToTrash } from "../../scripts/lib/git/trash";

const KEPT_TEXT = new Set([".md", ".markdown", ".txt", ".prompt"]);

const COLUMNS = [
  { table: "tasks", column: "preview_image", key: "id" },
  { table: "tasks", column: "preview_rejected", key: "id" },
  { table: "tasks", column: "description", key: "id" },
  { table: "tasks", column: "delivery_summary", key: "id" },
  { table: "task_comments", column: "media", key: "task_id" },
  { table: "task_comments", column: "content", key: "task_id" },
] as const;

/** A path as JSON escapes it, as a plain column holds it, and with forward slashes. */
const spellings = (path: string): string[] => [JSON.stringify(path).slice(1, -1), path, path.replaceAll("\\", "/")];

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    return e.isDirectory() ? filesUnder(path) : e.isFile() ? [path] : [];
  });
}

/** Null when the folder is gone (or never existed), else why it stays. */
export async function removeCardEvidence(o: {
  db: Database;
  taskId: string;
  dir: string;
  attachmentsDir: string;
  trash: MoveToTrash;
}): Promise<string | null> {
  if (!existsSync(o.dir)) return null;
  const present = COLUMNS.filter((c) => (o.db.query(`PRAGMA table_info(${c.table})`).all() as { name: string }[]).some((x) => x.name === c.column));
  const rows = present.flatMap((c) => (o.db.query(`SELECT rowid AS rowid, ${c.column} AS value FROM ${c.table} WHERE ${c.key} = ?`).all(o.taskId) as { rowid: number; value: string | null }[])
    .filter((r) => typeof r.value === "string" && r.value !== "")
    .map((r) => ({ ...c, rowid: r.rowid, value: r.value as string, was: r.value as string })));

  for (const file of filesUnder(o.dir)) {
    const from = spellings(file);
    const referenced = rows.some((r) => from.some((n) => r.value.includes(n)));
    if (!referenced && !KEPT_TEXT.has(extname(file).toLowerCase())) continue;
    const to = join(o.attachmentsDir, relative(o.dir, file));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(file, to);
    const into = spellings(to);
    for (const r of rows) from.forEach((n, i) => { r.value = r.value.replaceAll(n, into[i]!); });
  }
  o.db.transaction(() => {
    for (const r of rows) if (r.value !== r.was) o.db.query(`UPDATE ${r.table} SET ${r.column} = ? WHERE rowid = ?`).run(r.value, r.rowid);
  })();

  const gone = await o.trash(o.dir, { task: o.taskId }).catch((err: Error) => ({ ok: false, error: err.message }));
  return !gone.ok || existsSync(o.dir) ? `Cestino: ${gone.error ?? "la cartella è ancora lì"}` : null;
}
