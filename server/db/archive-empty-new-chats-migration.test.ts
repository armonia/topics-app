/** Migration 20261221002240 run for real: only abandoned empty «New Chat» topics are archived. @covers LAYOUT-02 */
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("archives old empty New Chats; keeps used, recent, named and layout-open ones", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT, session_key TEXT, archived INTEGER DEFAULT 0, initial_message TEXT, created_at TEXT, updated_at TEXT)");
  db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT)");
  db.run("CREATE TABLE provider_sessions (provider TEXT, session_key TEXT)");
  for (const t of ["claude_code_sessions", "codex_sessions", "muse_sessions"]) db.run(`CREATE TABLE ${t} (session_key TEXT)`);
  db.run("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT)");
  const old = "2026-11-19T10:00:00.000Z";
  const recent = new Date(Date.now() - 3600_000).toISOString();
  const add = (id: string, name: string, created: string, initial: string | null = null) =>
    db.run("INSERT INTO topics (id, name, session_key, created_at, updated_at, initial_message) VALUES (?, ?, ?, ?, ?, ?)", [id, name, `k-${id}`, created, created, initial]);
  add("empty", "New Chat", old);
  add("with-msg", "New Chat", old);
  db.run("INSERT INTO messages VALUES ('m1', 'k-with-msg')");
  add("with-session", "New Chat", old);
  db.run("INSERT INTO provider_sessions VALUES ('claude', 'k-with-session')");
  for (const t of ["claude_code_sessions", "codex_sessions", "muse_sessions"]) {
    add(`with-${t}`, "New Chat", old);
    db.run(`INSERT INTO ${t} VALUES ('k-with-${t}')`);
  }
  add("with-initial", "New Chat", old, "hello");
  add("recent", "New Chat", recent);
  add("named", "My chat", old);
  add("open-in-layout", "New Chat", old);
  db.run("INSERT INTO ui_state VALUES ('layout', '{\"openPanels\":[\"open-in-layout\"]}')");

  db.exec(readFileSync(join(import.meta.dir, "migrations", "20261221002240-archive-empty-new-chats.sql"), "utf8"));

  const archived = (db.query("SELECT id FROM topics WHERE archived = 1 ORDER BY id").all() as { id: string }[]).map(r => r.id);
  expect(archived).toEqual(["empty"]);
});
