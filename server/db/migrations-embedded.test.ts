/**
 * @covers SCHEMA-01
 */
// PARITY GATE for the embedded-migrations manifest.
//
// The server sidecar (bun build --compile) can't read runtime/db/migrations/*.sql
// from disk — import.meta.dir is virtual there — so it runs the migrations baked
// into migrations-embedded.ts, which a Bun macro fills from the folder while the
// module is transpiled (migrations-embedded.macro.ts). This test checks that
// what the module carries is the folder, 1:1 (version + name + exact SQL), and
// that the module itself stays free of a list.

import { test, expect } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import { closeDatabase, initDatabase } from "../../scripts/lib/db/db";

const MIGRATIONS_DIR = join(import.meta.dir, "migrations");

/** The on-disk migrations, in the same shape + order as the manifest. */
function diskMigrations() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+-.+\.sql$/.test(f))
    .sort()
    .map((name) => ({
      version: parseInt(name.match(/^(\d+)-/)![1], 10),
      name,
      sql: readFileSync(join(MIGRATIONS_DIR, name), "utf-8"),
    }));
}

test("embedded manifest covers every on-disk migration", () => {
  const disk = diskMigrations();
  const embeddedNames = EMBEDDED_MIGRATIONS.map((m) => m.name).sort();
  const diskNames = disk.map((m) => m.name).sort();
  // Surface a readable filename diff before the deeper content assertion.
  expect(embeddedNames).toEqual(diskNames);
});

test("embedded manifest matches disk 1:1 on version + name + SQL content", () => {
  const disk = diskMigrations();
  const embedded = EMBEDDED_MIGRATIONS.slice().sort((a, b) => a.version - b.version);

  expect(embedded.length).toBe(disk.length);
  for (const d of disk) {
    const e = embedded.find((m) => m.name === d.name);
    expect(e, `migration ${d.name} missing from embedded manifest`).toBeDefined();
    expect(e!.version, `version mismatch for ${d.name}`).toBe(d.version);
    // Exact byte-for-byte SQL, not just the names.
    expect(e!.sql, `SQL content drift for ${d.name}`).toBe(d.sql);
  }
});

test("the manifest is in the runner's order: by number, then by name", () => {
  const sorted = EMBEDDED_MIGRATIONS.slice().sort((a, b) => a.version - b.version || (a.name < b.name ? -1 : 1));
  expect(EMBEDDED_MIGRATIONS.map((m) => m.name)).toEqual(sorted.map((m) => m.name));
});

// A branch cut while the list was in git can resolve its merge by keeping the
// list: parity would pass until the next migration lands. The script is what
// restores the module, so the committed file must be exactly what it writes.
test("the committed module holds no list: it is what scripts/gen-migrations-manifest.ts writes", () => {
  const repoRoot = join(import.meta.dir, "..", "..");
  const root = mkdtempSync(join(tmpdir(), "manifest-restore-"));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "server", "db"), { recursive: true });
    cpSync(join(repoRoot, "scripts", "gen-migrations-manifest.ts"), join(root, "scripts", "gen-migrations-manifest.ts"));
    expect(Bun.spawnSync([process.execPath, join(root, "scripts", "gen-migrations-manifest.ts")]).exitCode).toBe(0);
    expect(readFileSync(join(import.meta.dir, "migrations-embedded.ts"), "utf-8"))
      .toBe(readFileSync(join(root, "server", "db", "migrations-embedded.ts"), "utf-8"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ogni migration compare UNA volta nel manifest, e il numero è quello del nome", () => {
  const names = EMBEDDED_MIGRATIONS.map((m) => m.name);
  expect(new Set(names).size).toBe(names.length);
  for (const m of EMBEDDED_MIGRATIONS) {
    expect(m.version, `numero incoerente col nome per ${m.name}`)
      .toBe(parseInt(m.name.match(/^(\d+)-/)![1], 10));
  }
});

test("without the migrations folder (compiled sidecar) the schema is built from the manifest", () => {
  // `db.ts` loads the manifest only in this case, with a lazy `require`: this
  // checks that the branch really works, not just that the manifest matches
  // the disk. The base has no `runtime/db/migrations`, like the binary.
  const root = mkdtempSync(join(tmpdir(), "embedded-fallback-"));
  const savedDataDir = process.env.DATA_DIR;
  delete process.env.DATA_DIR;
  try {
    closeDatabase();
    const db = initDatabase(join(root, "bundle"), root);
    const applied = (db.query("SELECT name FROM schema_migrations").all() as { name: string }[]).map((r) => r.name).sort();
    expect(applied).toEqual(EMBEDDED_MIGRATIONS.map((m) => m.name).sort());
  } finally {
    closeDatabase();
    if (savedDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = savedDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});
