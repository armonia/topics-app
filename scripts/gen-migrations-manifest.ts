#!/usr/bin/env bun
// Restores scripts/lib/db/migrations-embedded.ts. Nothing to regenerate: the manifest is a fixed module that Bun fills
// from runtime/db/migrations/ while it transpiles it (migrations-embedded.macro.ts).
//
// Kept for the branches cut while the manifest was a generated list, one line per migration: merging main into one
// leaves the list (or half of it) in the file, and the board's realign runs this script to settle it
// (server/services/conflict-git.ts, task-automerge.ts). Removable, with those two callers, once no such branch is open.

import { writeFileSync } from "fs";
import { join } from "path";

const MANIFEST = `/**
 * The migrations baked into the \`bun build --compile\` server sidecar, where
 * runtime/db/migrations/ does not exist on disk (scripts/lib/db/db.ts, resolveMigrations).
 *
 * NOTHING TO EDIT OR REGENERATE HERE when you add a migration. The list is not in
 * git: Bun reads the folder while it transpiles this module (a macro), so tests
 * and the compiled binary always carry what is in the folder. A list in git was
 * the one file every branch with a migration had to touch, and GitHub, which
 * ignores \`merge=union\`, reported each pair of them as a conflict.
 */
import { embedMigrations } from "./migrations-embedded.macro" with { type: "macro" };

export interface EmbeddedMigration {
  version: number;
  name: string;
  sql: string;
}

/** @knipignore loaded with require() by db.ts, which knip does not follow. */
export const EMBEDDED_MIGRATIONS: EmbeddedMigration[] = embedMigrations();
`;

writeFileSync(join(import.meta.dir, "lib", "db", "migrations-embedded.ts"), MANIFEST);
console.log("[gen-migrations] scripts/lib/db/migrations-embedded.ts reads runtime/db/migrations/ by itself: nothing to generate");
