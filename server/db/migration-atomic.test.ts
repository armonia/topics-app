/**
 * A migration that fails halfway leaves the database as it was, and running the
 * files statement by statement builds the same schema as before.
 *
 * @covers MIGRATE-ATOMIC-01
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../../scripts/lib/db/db";
import { MIGRATION_STEPS } from "../../scripts/lib/db/migration-steps";
import { splitSql } from "../../scripts/lib/db/split-sql";

const BASE = join(import.meta.dir, "..", "..");
const MIGRATIONS = join(import.meta.dir, "migrations");
const MOVE = readdirSync(MIGRATIONS).find((f) => f.endsWith("-topic-prompt-last-column.sql"))!;
const root = mkdtempSync(join(tmpdir(), "migration-atomic-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function open(name: string): Database {
  const db = new Database(join(root, name));
  db.run("PRAGMA foreign_keys = ON");
  return db;
}

const schema = (db: Database) => db.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();

describe("a migration that fails halfway", () => {
  test("the disk filling up while the prompts are copied leaves column, prompts and registry as they were", () => {
    const before = join(root, "base", "runtime", "db", "migrations");
    mkdirSync(before, { recursive: true });
    for (const f of readdirSync(MIGRATIONS)) if (f.endsWith(".sql") && parseInt(f, 10) < parseInt(MOVE, 10)) copyFileSync(join(MIGRATIONS, f), join(before, f));
    const db = open("full.db");
    runMigrations(db, join(root, "base"));
    const insert = db.prepare("INSERT INTO topics (id, name, slug, session_key, system_prompt, created_at, updated_at) VALUES (?, 'n', ?, ?, ?, 'now', 'now')");
    db.transaction(() => { for (let i = 0; i < 300; i++) insert.run(`t${i}`, `s${i}`, `k${i}`, "p".repeat(10_000)); })();
    const state = () => ({
      schema: schema(db),
      prompts: db.query("SELECT COUNT(*) AS n, SUM(length(system_prompt)) AS bytes FROM topics").get(),
      applied: db.query("SELECT name FROM schema_migrations ORDER BY name").all(),
    });
    const untouched = state();
    const { page_count } = db.query("PRAGMA page_count").get() as { page_count: number };
    db.run(`PRAGMA max_page_count = ${page_count + 100}`);

    expect(() => runMigrations(db, BASE)).toThrow(/full/);

    expect(state()).toEqual(untouched);
    db.close();
  }, 60_000);
});

describe("statement by statement", () => {
  test("strings, comments and trigger bodies do not cut a statement", () => {
    expect(splitSql("-- a; b\nSELECT 'x;y'; /* ; */\nSELECT \"a;\" FROM t;\n-- tail;\n")).toEqual([
      "-- a; b\nSELECT 'x;y';",
      "/* ; */\nSELECT \"a;\" FROM t;",
    ]);
    const trigger = "CREATE TRIGGER g AFTER INSERT ON t BEGIN UPDATE t SET a = CASE WHEN 1 THEN 2 END; DELETE FROM t; END;";
    expect(splitSql(`${trigger}\nSELECT 1`)).toEqual([trigger, "SELECT 1"]);
  });

  test("all migrations from zero give the schema the whole-file run gave", () => {
    const current = open("current.db");
    runMigrations(current, BASE);
    // The previous runner: each file whole. On a fresh database no statement fails, so it is the reference.
    const reference = open("reference.db");
    reference.run("CREATE TABLE schema_migrations (version INTEGER, name TEXT PRIMARY KEY, applied_at TEXT)");
    const files = (current.query("SELECT name FROM schema_migrations WHERE name LIKE '%.sql' ORDER BY version, name").all() as { name: string }[]).map((r) => r.name);
    expect(files.length).toBe(readdirSync(MIGRATIONS).filter((f) => /^\d+-.+\.sql$/.test(f)).length);
    for (const file of files) {
      reference.transaction(() => {
        reference.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
        MIGRATION_STEPS[file]?.(reference);
      })();
    }
    const tables = (db: Database) => schema(db).filter((o) => (o as { name: string }).name !== "schema_migrations" && (o as { tbl_name: string }).tbl_name !== "schema_migrations");
    expect(tables(current)).toEqual(tables(reference));
    current.close();
    reference.close();
  }, 60_000);
});
