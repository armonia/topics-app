/**
 * The bundle-time reader behind migrations-embedded.ts: Bun runs it while it
 * transpiles that module (`with { type: "macro" }`) and inlines what it returns.
 * Never import it normally: at run time in a compiled binary there is no folder
 * to read.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EmbeddedMigration } from "./migrations-embedded";

/** Every `migrations/*.sql`, by number and then by name (the runner's order). */
export function embedMigrations(): EmbeddedMigration[] {
  const dir = join(import.meta.dir, "..", "..", "..", "runtime", "db", "migrations");
  const versionOf = (name: string) => parseInt(name, 10);
  const names = readdirSync(dir)
    .filter((name) => /^\d+-.+\.sql$/.test(name))
    .sort((a, b) => versionOf(a) - versionOf(b) || (a < b ? -1 : a > b ? 1 : 0));
  // Thrown while bundling: a binary without migrations would boot with no tables.
  if (names.length === 0) throw new Error(`no migration .sql files in ${dir}`);
  return names.map((name) => ({ version: versionOf(name), name, sql: readFileSync(join(dir, name), "utf-8") }));
}
