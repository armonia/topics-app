#!/usr/bin/env bun
/**
 * WARM THE DATABASE BEFORE A RELEASE THAT BUILDS AN INDEX ON A LARGE TABLE.
 *
 * Migrations run during boot, before the server answers. On a cold file cache a
 * CREATE INDEX over a table of gigabytes held the boot 77 s, on top of a boot
 * that can already take 103 s: past the 180 s after which the release is rolled
 * back. With the file already read by another process it took 4.5 s. So
 * `release.sh switch` runs this while the old server is still serving.
 *
 * It reads the database file as plain bytes: no SQLite lock, nothing written.
 * The only SQLite access is read-only, to know which migrations are pending.
 *
 * Usage: release-warm-indexes.ts <release dir> <database file>
 */
import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

/** Rows (by the highest rowid, which costs one seek) from which a table counts as large. */
export const LARGE_TABLE_ROWS = 50_000;
/** A slow disk must not hold a release for ever. */
const READ_DEADLINE_MS = 5 * 60_000;
const INDEX_ON = /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?\S+\s+ON\s+["`[]?(\w+)/gi;

/** The large tables that a migration not yet applied builds an index on. */
export function largeTablesToIndex(migrationsDir: string, db: Database, minRows = LARGE_TABLE_ROWS): string[] {
  const applied = new Set((db.query("SELECT name FROM schema_migrations").all() as { name: string }[]).map((r) => r.name));
  const tables = new Set<string>();
  for (const file of readdirSync(migrationsDir)) {
    if (!file.endsWith(".sql") || applied.has(file)) continue;
    const sql = readFileSync(join(migrationsDir, file), "utf8").replace(/--.*$/gm, "");
    for (const match of sql.matchAll(INDEX_ON)) tables.add(match[1]!);
  }
  return [...tables].filter((table) => {
    try {
      const row = db.query(`SELECT MAX(rowid) AS n FROM "${table}"`).get() as { n: number | null };
      return (row.n ?? 0) >= minRows;
    } catch {
      return false; // Created by the same release, or without a rowid.
    }
  });
}

/** Reads a file from start to end into the file cache; the bytes read. */
function readThrough(path: string, deadline: number): number {
  const chunk = Buffer.allocUnsafe(4 << 20);
  const fd = openSync(path, "r");
  let total = 0;
  try {
    for (let n = 1; n > 0 && Date.now() < deadline; total += n) n = readSync(fd, chunk, 0, chunk.length, null);
  } finally {
    closeSync(fd);
  }
  return total;
}

if (import.meta.main) {
  const [releaseDir, dbPath] = process.argv.slice(2);
  if (!releaseDir || !dbPath) {
    console.error("usage: release-warm-indexes.ts <release dir> <database file>");
    process.exit(2);
  }
  // A release from before the move keeps its migrations in the old server folder.
  const current = join(releaseDir, "runtime", "db", "migrations");
  const migrationsDir = existsSync(current) ? current : join(releaseDir, "server", "db", "migrations");
  if (existsSync(dbPath) && existsSync(migrationsDir)) {
    const db = new Database(dbPath, { readonly: true });
    const tables = largeTablesToIndex(migrationsDir, db);
    db.close();
    if (tables.length > 0) {
      const t0 = Date.now();
      let bytes = 0;
      for (const path of [dbPath, `${dbPath}-wal`]) if (existsSync(path)) bytes += readThrough(path, t0 + READ_DEADLINE_MS);
      console.log(`index on ${tables.join(", ")} pending: read ${Math.round(bytes / 1e6)} MB in ${Math.round((Date.now() - t0) / 1000)} s`);
    }
  }
}
