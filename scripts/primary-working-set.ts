#!/usr/bin/env bun
/**
 * `bun run scripts/primary-working-set.ts [--db <path>] [--media <dir>]`
 *
 * Prints the working set of `media/` a primary switch would ship
 * (`workingSetMediaRelativePaths`, `server/lib/primary-switch-files.ts`), one
 * relative path per line — the same rule the switch itself applies, so a
 * pre-copy built from this list (`rsync --files-from=<this output>`) never
 * drifts from what the switch will actually send.
 *
 * Defaults to this computer's own DB and media folder; pass `--db` and
 * `--media` to run it against a copy instead. Read-only: opens the DB
 * `{ readonly: true }` and writes nothing.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { LIVE_DB_NAME, resolveAppDataDir, resolveDataDir, resolveStateDir } from "../server/lib/data-dir";
import { workingSetMediaRelativePaths } from "../server/lib/primary-switch-files";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

const stateDir = resolveStateDir(process.cwd());
const dbPath = arg("db") ?? join(resolveDataDir(stateDir), LIVE_DB_NAME);
const mediaDir = arg("media") ?? join(resolveAppDataDir(), "media");

const db = new Database(dbPath, { readonly: true });
try {
  for (const rel of workingSetMediaRelativePaths(db, mediaDir)) console.log(rel);
} finally {
  db.close();
}
