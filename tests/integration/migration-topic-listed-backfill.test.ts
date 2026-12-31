/**
 * Backfill of `listed` for the chats that existed before the column:
 * `20261217031630-topic-listed-backfill.sql`.
 *
 * The test runs the migration FILE on a synthetic database, not a copy of its
 * predicate: if the predicate changes, it changes under these cases. What
 * matters is as much what it marks (a worked-on project chat with no tab) as
 * what it leaves alone (archived, bare, sub-agent, card session, worktree).
 * @covers TOPIC-LISTED-01
 */
import { describe, expect, test, beforeAll } from "bun:test";
import { initDatabase } from "../../scripts/lib/db/db";
import * as fs from "node:fs";
import path from "node:path";
import { setupTestDataDir, PROJECT_ROOT, testTmpDir } from "./helpers";

const TEST_DATA = testTmpDir("migration-topic-listed-backfill-data");

const MIGRATION_SQL = fs.readFileSync(
  path.join(PROJECT_ROOT, "runtime/db/migrations/20261217031630-topic-listed-backfill.sql"),
  "utf-8",
);

beforeAll(() => setupTestDataDir(TEST_DATA));

type TopicRow = {
  id: string;
  project?: string | null;
  archived?: 0 | 1;
  parent?: string | null;
  worktree?: string | null;
  messages?: number;
};

function insertTopic(ctx: { db: ReturnType<typeof initDatabase> }, r: TopicRow): void {
  const now = new Date().toISOString();
  const sessionKey = `topic:${r.id}`;
  ctx.db
    .prepare(
      `INSERT INTO topics (id, name, slug, parent_id, session_key, project_path, archived, worktree_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(r.id, r.id, r.id, r.parent ?? null, sessionKey, r.project === undefined ? "/tmp/project-a" : r.project, r.archived ?? 0, r.worktree ?? null, now, now);
  const msg = ctx.db.prepare(`INSERT INTO messages (id, session_key, role, content, timestamp) VALUES (?, ?, 'user', 'hello', ?)`);
  for (let i = 0; i < (r.messages ?? 0); i++) msg.run(`${r.id}-m${i}`, sessionKey, now);
}

const listedOf = (ctx: { db: ReturnType<typeof initDatabase> }, id: string) =>
  (ctx.db.query(`SELECT listed FROM topics WHERE id = ?`).get(id) as { listed: number }).listed;

describe("migration topic-listed-backfill: existing chats handed over before `listed`", () => {
  test("a worked-on project chat with no tab is listed, the others stay as they were", async () => {
    const ctx = { db: initDatabase(PROJECT_ROOT) };
    // Synthetic shapes: the worktree and the card's project are not seeded.
    ctx.db.exec("PRAGMA foreign_keys = OFF");
    insertTopic(ctx, { id: "handed-over", messages: 3 });
    insertTopic(ctx, { id: "archived-one", archived: 1, messages: 3 });
    insertTopic(ctx, { id: "bare-chat", messages: 0 });
    insertTopic(ctx, { id: "loose-chat", project: null, messages: 2 });
    insertTopic(ctx, { id: "sub-agent", parent: "handed-over", messages: 2 });
    insertTopic(ctx, { id: "worktree-session", worktree: "wt-1", messages: 2 });
    insertTopic(ctx, { id: "card-session", messages: 2 });
    const now = new Date().toISOString();
    ctx.db
      .prepare(`INSERT INTO tasks (id, project_id, text, topic_id, created_at, updated_at) VALUES ('t1', 'p1', 'card', 'card-session', ?, ?)`)
      .run(now, now);

    ctx.db.exec(MIGRATION_SQL);

    expect(listedOf(ctx, "handed-over")).toBe(1);
    expect(listedOf(ctx, "archived-one")).toBe(0);
    expect(listedOf(ctx, "bare-chat")).toBe(0);
    expect(listedOf(ctx, "loose-chat")).toBe(0);
    expect(listedOf(ctx, "sub-agent")).toBe(0);
    expect(listedOf(ctx, "worktree-session")).toBe(0);
    expect(listedOf(ctx, "card-session")).toBe(0);
  });
});
