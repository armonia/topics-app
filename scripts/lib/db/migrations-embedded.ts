/**
 * The migrations baked into the `bun build --compile` server sidecar, where
 * runtime/db/migrations/ does not exist on disk (scripts/lib/db/db.ts, resolveMigrations).
 *
 * NOTHING TO EDIT OR REGENERATE HERE when you add a migration. The list is not in
 * git: Bun reads the folder while it transpiles this module (a macro), so tests
 * and the compiled binary always carry what is in the folder. A list in git was
 * the one file every branch with a migration had to touch, and GitHub, which
 * ignores `merge=union`, reported each pair of them as a conflict.
 */
import { embedMigrations } from "./migrations-embedded.macro" with { type: "macro" };

export interface EmbeddedMigration {
  version: number;
  name: string;
  sql: string;
}

/** @knipignore loaded with require() by db.ts, which knip does not follow. */
export const EMBEDDED_MIGRATIONS: EmbeddedMigration[] = embedMigrations();
