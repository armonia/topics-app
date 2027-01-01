/**
 * The real schema for the fixtures of the chat parity tests, born from the Rust
 * migrations (`native/server-db`, `driver_db`).
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DRIVER = process.env.TOPICS_DB_DRIVER
  ?? join(import.meta.dir, "server-db/target/release", process.platform === "win32" ? "driver_db.exe" : "driver_db");

let template: Uint8Array | null = null;

/** The bytes of an empty database with every migration applied. */
function migrated(): Uint8Array {
  if (template) return template;
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-db/Cargo.toml`);
  const dir = mkdtempSync(join(tmpdir(), "chat-schema-"));
  try {
    const path = join(dir, "t.db");
    const run = spawnSync(DRIVER, [], { input: `${JSON.stringify({ op: "migrate", db: path, dir: null })}\n`, encoding: "utf8" });
    // The migration logs share stdout: the reply is the last line.
    if (run.status !== 0 || run.stdout.trim().split("\n").pop() !== '{"ok":null}') throw new Error(`migrate failed: ${run.stdout}${run.stderr}`);
    const db = new Database(path);
    // Out of WAL: an image in WAL mode cannot be deserialized.
    db.run("PRAGMA journal_mode = DELETE");
    template = db.serialize();
    db.close();
    return template;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Writes a migrated, empty database at `path`. */
export function migratedDatabase(path: string): Database {
  writeFileSync(path, migrated());
  return new Database(path);
}

/** The statements that create these tables, their indexes and triggers, in the real schema. */
export function schemaOf(...tables: string[]): string[] {
  const db = Database.deserialize(migrated());
  try {
    return tables.flatMap((table) => {
      const found = db.query("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY type != 'table', rowid").all(table) as { sql: string }[];
      if (found.length === 0) throw new Error(`no table ${table} in the migrated schema`);
      return found.map((row) => row.sql);
    });
  } finally {
    db.close();
  }
}

/** Rows by table, as a case records them. */
type Cell = string | number | null | { blob: string };
type Rows = Record<string, Array<Record<string, Cell>>>;

/** A migrated database at `path` holding exactly these rows (in the tables they name). */
export function databaseWith(path: string, rows: Rows): Database {
  const db = migratedDatabase(path);
  const triggers = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as { name: string; sql: string }[];
  db.run("PRAGMA foreign_keys = OFF");
  for (const { name } of triggers) db.run(`DROP TRIGGER "${name}"`);
  for (const [table, list] of Object.entries(rows)) {
    db.run(`DELETE FROM "${table}"`);
    for (const row of list) {
      const names = Object.keys(row);
      db.query(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
        .run(...Object.values(row).map((v) => (v !== null && typeof v === "object" ? Buffer.from(v.blob, "base64") : v)));
    }
  }
  for (const { sql } of triggers) db.run(sql);
  return db;
}
