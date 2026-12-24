/**
 * The channel a project already had becomes its first link, and nothing else is linked.
 *
 * @covers PROJECT-CHANNEL-01
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SQL = readFileSync(join(import.meta.dir, "migrations/20261223183945-project-channels.sql"), "utf8");

test("the single channel is copied into the links and its old column stays as it was", () => {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.run("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, updated_at TEXT, channel_chat TEXT)");
  db.run("INSERT INTO projects VALUES ('a', 'A', '2026-12-21', '900'), ('b', 'B', '2026-12-21', NULL), ('c', 'C', '2026-12-21', '900')");
  db.exec(SQL);
  expect(db.query("SELECT project_id, chat FROM project_channels ORDER BY project_id").all()).toEqual([{ project_id: "a", chat: "900" }, { project_id: "c", chat: "900" }]);
  // Going back to the version before must find its channels where it left them.
  expect(db.query("SELECT id, channel_chat FROM projects ORDER BY id").all()).toEqual([{ id: "a", channel_chat: "900" }, { id: "b", channel_chat: null }, { id: "c", channel_chat: "900" }]);
  db.run("DELETE FROM projects WHERE id = 'a'");
  expect(db.query("SELECT count(*) AS n FROM project_channels").get()).toEqual({ n: 1 });
});
