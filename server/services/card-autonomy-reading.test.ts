/**
 * The board's reading is computed in a Worker (a file database) and kept in
 * memory until it is older than the TTL.
 *
 * @covers KANBAN-AUTONOMY-01
 */
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../../scripts/lib/db/db";
import { AUTONOMY_TTL_MS, boardAutonomy } from "./card-autonomy-reading";

test("a file database is counted off the main thread, and the reading is kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "card-autonomy-reading-"));
  const db = new Database(join(dir, "topics.db"), { create: true });
  try {
    runMigrations(db, join(import.meta.dir, "..", ".."));
    db.run("PRAGMA foreign_keys = OFF");
    const now = Date.now();
    const at = new Date(now - 1000).toISOString();
    const add = (id: string) => db.run(
      "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, completed_at, dispatch_attempts) VALUES (?1, 'p', ?1, 'done', ?2, ?2, ?2, 1)",
      [id, at],
    );
    add("a");
    expect((await boardAutonomy(db, "p", now)).total).toBe(1);
    add("b");
    expect((await boardAutonomy(db, "p", now + 1000)).total).toBe(1);
    // Stale: the old reading is served at once, the new one follows.
    const later = now + AUTONOMY_TTL_MS;
    expect((await boardAutonomy(db, "p", later)).total).toBe(1);
    let total = 1;
    for (let i = 0; i < 100 && total === 1; i++) {
      await Bun.sleep(100);
      total = (await boardAutonomy(db, "p", later)).total;
    }
    expect(total).toBe(2);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
