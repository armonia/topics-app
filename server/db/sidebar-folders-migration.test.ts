/**
 * The container projects become sidebar folders, once, on a database built by
 * the real migrations with synthetic rows and directories.
 *
 * @covers TOPIC-FOLDER-03
 */
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectIdForPath } from "../../shared/board-base";
import { runMigrations } from "../../scripts/lib/db/db";

const MIGRATIONS = join(import.meta.dir, "migrations");
const FOLDERS = readdirSync(MIGRATIONS).find((f) => f.endsWith("-sidebar-folders.sql"))!;
const root = mkdtempSync(join(tmpdir(), "folders-migration-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const into = join(root, "base", "runtime", "db", "migrations");
const copy = (keep: (file: string) => boolean) => {
  mkdirSync(into, { recursive: true });
  for (const f of readdirSync(MIGRATIONS)) if (f.endsWith(".sql") && keep(f)) copyFileSync(join(MIGRATIONS, f), join(into, f));
};

function dir(name: string, files: Record<string, string>): string {
  const path = join(root, "disk", name);
  mkdirSync(path, { recursive: true });
  for (const [file, body] of Object.entries(files)) writeFileSync(join(path, file), body);
  return path;
}

test("a README-only project with children, no git, chats or cards becomes a folder; the others stay", () => {
  copy((f) => f < FOLDERS);
  const db = new Database(join(root, "topics.db"));
  runMigrations(db, join(root, "base"));

  const project = (id: string, path: string, parent: string | null = null) =>
    db.run(
      "INSERT INTO projects (id, name, slug, path, color, icon, archived, parent_id, merge_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'accorpa', 'now', 'now')",
      [id, `Name ${id}`, id, path, id === "box" ? "#10b981" : null, id === "box" ? "📦" : null, parent],
    );
  const container = (id: string, files: Record<string, string> = { "README.md": "# box\n" }) => {
    const path = dir(id, files);
    project(id, path);
    project(`${id}-kid`, dir(`${id}-kid`, {}), id);
    return path;
  };
  const box = container("box");
  project("box-second", dir("box-second", {}), "box");
  container("has-git", { "README.md": "x", ".git": "gitdir: elsewhere" });
  container("has-source", { "README.md": "x", "index.ts": "" });
  const withChat = container("has-chat");
  const carded = container("has-card");
  project("childless", dir("childless", { "README.md": "x" }));
  db.run("INSERT INTO topics (id, name, slug, session_key, project_path, archived, created_at, updated_at) VALUES ('t', 'n', 's', 'k', ?, 1, 'now', 'now')", [withChat]);
  db.run("INSERT INTO tasks (id, project_id, text, created_at, updated_at) VALUES ('c', ?, 'x', 'now', 'now')", [projectIdForPath(carded)]);
  db.run("INSERT INTO ui_state (key, value, payload_version, server_seq, updated_at) VALUES ('sidebar-state', ?, 2, 7, 'now')", [
    JSON.stringify({ pinnedItems: [`project:${box}`, "keep"] }),
  ]);

  copy((f) => f === FOLDERS);
  runMigrations(db, join(root, "base"));

  expect(db.query("SELECT name, color, icon, parent_id, is_open FROM sidebar_folders").all()).toEqual([
    { name: "Name box", color: "#10b981", icon: "📦", parent_id: null, is_open: 1 },
  ]);
  expect((db.query("SELECT item_key FROM sidebar_folder_items ORDER BY position").all() as { item_key: string }[]).map((r) => r.item_key))
    .toEqual([`project:${join(root, "disk", "box-kid")}`, `project:${join(root, "disk", "box-second")}`]);
  expect(db.query("SELECT id FROM projects WHERE archived = 1").all()).toEqual([{ id: "box" }]);
  expect(db.query("SELECT parent_id, merge_mode FROM projects WHERE id = 'box-kid'").get()).toEqual({ parent_id: null, merge_mode: "separa" });
  expect(db.query("SELECT parent_id FROM projects WHERE id = 'has-chat-kid'").get()).toEqual({ parent_id: "has-chat" });
  expect(db.query("SELECT value, server_seq FROM ui_state WHERE key = 'sidebar-state'").get()).toEqual({
    value: JSON.stringify({ pinnedItems: ["folder:box", "keep"] }),
    server_seq: 8,
  });
  // The directory stays on disk.
  expect(existsSync(join(box, "README.md"))).toBe(true);
  db.close();
});
