/** Migration 20261210090000 run for real: a project published by script gets the mode, the rest stay `github`. @covers KANBAN-141 */
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("projects published from the local main are set to publish-script, others untouched", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, publish_mode TEXT NOT NULL DEFAULT 'github', channel_chat TEXT)");
  for (const [id, name] of [["a", "Jarvis"], ["b", "Casa di Jarvis"], ["c", "jarvis-voice"], ["d", "topics-app"]]) {
    db.run("INSERT INTO projects (id, name) VALUES (?, ?)", [id, name]);
  }
  db.exec(readFileSync(join(import.meta.dir, "migrations", "20261210090000-project-publish-mode-script.sql"), "utf8"));
  const mode = (id: string) => (db.query("SELECT publish_mode AS m FROM projects WHERE id = ?").get(id) as { m: string }).m;
  expect(["a", "b", "c"].map(mode)).toEqual(["publish-script", "publish-script", "publish-script"]);
  expect(mode("d")).toBe("github");
});
