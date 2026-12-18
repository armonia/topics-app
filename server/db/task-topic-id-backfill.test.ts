/**
 * Migration 20261215223600 (tasks.topic_id), executed for real: the .sql file
 * itself, on a database that already has cards, chats and attempts in it.
 * @covers KANBAN-150
 */
import { test, expect, describe } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const MIGRATION = join(import.meta.dir, "migrations", "20261215223600-task-topic-id.sql");

/** The tables the migration reads, with the columns they had before it. */
function oldDb(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY)");
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, assigned_topic_id TEXT)");
  db.run(`CREATE TABLE task_attempts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, idx INTEGER NOT NULL,
    topic_id TEXT, created_at TEXT NOT NULL, selected_at TEXT)`);
  db.run("CREATE INDEX idx_task_attempts_task ON task_attempts(task_id)");
  return db;
}
const chat = (db: Database, ...ids: string[]) => { for (const id of ids) db.run("INSERT INTO topics (id) VALUES (?)", [id]); };
const card = (db: Database, id: string, createdAt: string, assigned: string | null = null) =>
  db.run("INSERT INTO tasks (id, created_at, assigned_topic_id) VALUES (?, ?, ?)", [id, createdAt, assigned]);
const attempt = (db: Database, taskId: string, idx: number, topicId: string, createdAt: string, selectedAt: string | null = null) =>
  db.run("INSERT INTO task_attempts (id, task_id, idx, topic_id, created_at, selected_at) VALUES (?, ?, ?, ?, ?, ?)",
    [`${taskId}-${idx}`, taskId, idx, topicId, createdAt, selectedAt]);
const topicOf = (db: Database, id: string) => (db.query("SELECT topic_id FROM tasks WHERE id = ?").get(id) as { topic_id: string | null }).topic_id;

describe("migration 20261215223600 run for real on a database that already has cards", () => {
  test("the running chat wins, then the selected attempt, then the latest one", () => {
    const db = oldDb();
    chat(db, "c-run", "c-old", "c-winner", "c-loser", "c-first", "c-second");
    // Running now: its current chat, even if an attempt names another one.
    card(db, "running", "2026-12-01T00:00:00Z", "c-run");
    attempt(db, "running", 1, "c-old", "2026-12-01T00:00:00Z");
    // A fan-out: idx 1 was chosen, idx 2 was launched last and lost.
    card(db, "fanout", "2026-12-02T00:00:00Z");
    attempt(db, "fanout", 1, "c-winner", "2026-12-02T00:00:00Z", "2026-12-02T05:00:00Z");
    attempt(db, "fanout", 2, "c-loser", "2026-12-02T00:00:01Z");
    // Sequential runs, nothing selected: the latest run's chat.
    card(db, "requeued", "2026-12-03T00:00:00Z");
    attempt(db, "requeued", 1, "c-first", "2026-12-03T00:00:00Z");
    attempt(db, "requeued", 2, "c-second", "2026-12-03T02:00:00Z");

    db.exec(readFileSync(MIGRATION, "utf8"));

    expect(topicOf(db, "running")).toBe("c-run");
    expect(topicOf(db, "fanout")).toBe("c-winner");
    expect(topicOf(db, "requeued")).toBe("c-second");
  });

  test("a chat that no longer exists is never written, and a card without any chat stays NULL", () => {
    const db = oldDb();
    chat(db, "c-alive");
    card(db, "gone-assigned", "2026-12-01T00:00:00Z", "c-deleted");
    attempt(db, "gone-assigned", 1, "c-alive", "2026-12-01T00:00:00Z");
    card(db, "never-ran", "2026-12-02T00:00:00Z");

    db.exec(readFileSync(MIGRATION, "utf8"));

    expect(topicOf(db, "gone-assigned")).toBe("c-alive");
    expect(topicOf(db, "never-ran")).toBeNull();
  });

  test("a chat shared through reuse_blocker_context stays with the card that opened it first", () => {
    const db = oldDb();
    chat(db, "c-shared");
    card(db, "blocker", "2026-12-01T00:00:00Z");
    attempt(db, "blocker", 1, "c-shared", "2026-12-01T00:00:00Z");
    // The blocked card ran in the blocker's chat and still names it.
    card(db, "blocked", "2026-12-01T01:00:00Z", "c-shared");

    db.exec(readFileSync(MIGRATION, "utf8"));

    expect(topicOf(db, "blocker")).toBe("c-shared");
    expect(topicOf(db, "blocked")).toBeNull();
  });

  test("one chat belongs to one card at most, afterwards too", () => {
    const db = oldDb();
    chat(db, "c-one");
    card(db, "a", "2026-12-01T00:00:00Z", "c-one");
    card(db, "b", "2026-12-02T00:00:00Z");

    db.exec(readFileSync(MIGRATION, "utf8"));

    expect(() => db.run("UPDATE tasks SET topic_id = 'c-one' WHERE id = 'b'")).toThrow(/UNIQUE/);
    // Many cards without a chat are fine: the index is partial.
    card(db, "c", "2026-12-03T00:00:00Z");
    expect((db.query("SELECT COUNT(*) AS n FROM tasks WHERE topic_id IS NULL").get() as { n: number }).n).toBe(2);
  });
});
