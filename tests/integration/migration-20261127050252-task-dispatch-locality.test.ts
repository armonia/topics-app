/**
 * `20261127050252-task-dispatch-locality.sql`: the nullable column that
 * remembers the classifier's locality verdict. It runs the FILE against a
 * synthetic tasks table and checks that the column appears, existing rows stay
 * NULL (no mass UPDATE) and it takes the two values.
 * @covers SCHEMA-07
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "./helpers";

const MIGRATION_SQL = fs.readFileSync(
  path.join(PROJECT_ROOT, "server/db/migrations/20261127050252-task-dispatch-locality.sql"),
  "utf-8",
);

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, text TEXT NOT NULL DEFAULT '')");
  db.run("INSERT INTO tasks (id, text) VALUES ('old', 'a card from before')");
  return db;
}

const columns = (db: Database) => db.prepare("PRAGMA table_info(tasks)").all() as { name: string; notnull: number; dflt_value: string | null }[];
const verdictOf = (db: Database) => (db.prepare("SELECT dispatch_locality AS v FROM tasks WHERE id = 'old'").get() as { v: string | null }).v;

describe("migration 20261127050252 (dispatch_locality)", () => {
  test("adds a nullable column with no default", () => {
    const db = makeDb();
    db.exec(MIGRATION_SQL);
    const col = columns(db).find((c) => c.name === "dispatch_locality");
    expect(col).toBeDefined();
    expect(col!.notnull).toBe(0);
    expect(col!.dflt_value).toBeNull();
  });

  test("existing rows stay NULL and the two verdicts are stored", () => {
    const db = makeDb();
    db.exec(MIGRATION_SQL);
    expect(verdictOf(db)).toBeNull();
    for (const v of ["generic", "local"]) {
      db.run("UPDATE tasks SET dispatch_locality = ? WHERE id = 'old'", [v]);
      expect(verdictOf(db)).toBe(v);
    }
  });
});
