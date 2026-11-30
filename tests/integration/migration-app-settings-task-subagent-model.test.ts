/**
 * The task-subagent-model migration: one nullable column on a settings row
 * that already exists, which must not change what that row said before. NULL
 * means "a sub-agent spawned inside a board task keeps the model its agent
 * profile picks" -- today's behaviour, unchanged until someone sets it.
 *
 * @covers SUBAGENT-11
 */
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SQL = readFileSync(
  join(import.meta.dir, "../../server/db/migrations/20261129185508-app-settings-task-subagent-model.sql"),
  "utf8",
);

test("adds task_subagent_model as NULL without touching the existing row", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE app_settings (id INTEGER PRIMARY KEY CHECK (id = 1), auto_dispatch INTEGER, output_language TEXT)");
  db.run("INSERT INTO app_settings (id, auto_dispatch, output_language) VALUES (1, 1, 'it')");

  db.run(SQL);

  expect(db.query("SELECT auto_dispatch, output_language, task_subagent_model FROM app_settings").get()).toEqual({
    auto_dispatch: 1,
    output_language: "it",
    task_subagent_model: null,
  });
});

test("the column takes a model name and goes back to NULL", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE app_settings (id INTEGER PRIMARY KEY CHECK (id = 1))");
  db.run("INSERT INTO app_settings (id) VALUES (1)");
  db.run(SQL);

  db.run("UPDATE app_settings SET task_subagent_model = 'opus' WHERE id = 1");
  expect(db.query("SELECT task_subagent_model FROM app_settings").get()).toEqual({ task_subagent_model: "opus" });
  db.run("UPDATE app_settings SET task_subagent_model = NULL WHERE id = 1");
  expect(db.query("SELECT task_subagent_model FROM app_settings").get()).toEqual({ task_subagent_model: null });
});
