/**
 * Test support for the permission policy: a real database, built by the real
 * migrations in a temp folder, with small row builders. A fake db would only
 * prove the fake, and the policy lives in the columns the migration adds.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { closeDatabase, initDatabase } from "../../scripts/lib/db/db";

const REPO_ROOT = join(import.meta.dir, "..", "..");

export interface TestDb {
  db: Database;
  close: () => void;
}

export function openPolicyTestDb(): TestDb {
  const dir = mkdtempSync(join(tmpdir(), "permission-policy-"));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = join(dir, "data");
  const db = initDatabase(REPO_ROOT);
  return {
    db,
    close: () => {
      closeDatabase();
      if (previous === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Inserts a row, filling every other NOT NULL column without a default so the helper survives schema growth. */
function insertRow(db: Database, table: string, given: Record<string, unknown>): void {
  const cols = db.query(`PRAGMA table_info(${table})`).all() as { name: string; type: string; notnull: number; dflt_value: unknown }[];
  const values = { ...given };
  for (const c of cols) {
    if (c.name in values || !c.notnull || c.dflt_value !== null) continue;
    values[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : c.name.endsWith("_at") ? new Date().toISOString() : "x";
  }
  const names = Object.keys(values);
  db.prepare(`INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...(Object.values(values) as never[]));
}

export function insertProject(db: Database, row: { id: string; path: string; policy?: string | null; rules?: string | null; archived?: number }): void {
  insertRow(db, "projects", { id: row.id, slug: row.id, name: row.id, path: row.path, permission_policy: row.policy ?? null, permission_rules: row.rules ?? null, archived: row.archived ?? 0 });
}

export function insertTopic(db: Database, row: { id: string; sessionKey: string; projectPath: string | null; policy?: string | null }): void {
  insertRow(db, "topics", { id: row.id, session_key: row.sessionKey, project_path: row.projectPath, permission_policy: row.policy ?? null });
}

export function insertCard(db: Database, row: { id: string; projectId: string; topicId: string }): void {
  insertRow(db, "tasks", { id: row.id, project_id: row.projectId, assigned_topic_id: row.topicId });
}

export function setGlobalPolicy(db: Database, policy: string | null): void {
  db.prepare("UPDATE app_settings SET default_permission_policy = ? WHERE id = 1").run(policy);
}
