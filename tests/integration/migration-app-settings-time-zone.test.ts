/**
 * The time zone migration: one nullable column on a settings row that already
 * exists, which must not change what that row said before. NULL means "the
 * device's own zone", so an installation that never touches the setting keeps
 * behaving as the device says.
 *
 * @covers APPSET-01
 */
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SQL = readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261128222053-app-settings-time-zone.sql"), "utf8");

test("adds time_zone as NULL without touching the existing row", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE app_settings (id INTEGER PRIMARY KEY CHECK (id = 1), auto_dispatch INTEGER, output_language TEXT)");
  db.run("INSERT INTO app_settings (id, auto_dispatch, output_language) VALUES (1, 1, 'it')");

  db.run(SQL);

  expect(db.query("SELECT auto_dispatch, output_language, time_zone FROM app_settings").get()).toEqual({
    auto_dispatch: 1,
    output_language: "it",
    time_zone: null,
  });
});

test("the column takes an IANA name and goes back to NULL", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE app_settings (id INTEGER PRIMARY KEY CHECK (id = 1))");
  db.run("INSERT INTO app_settings (id) VALUES (1)");
  db.run(SQL);

  db.run("UPDATE app_settings SET time_zone = 'America/New_York' WHERE id = 1");
  expect(db.query("SELECT time_zone FROM app_settings").get()).toEqual({ time_zone: "America/New_York" });
  db.run("UPDATE app_settings SET time_zone = NULL WHERE id = 1");
  expect(db.query("SELECT time_zone FROM app_settings").get()).toEqual({ time_zone: null });
});
