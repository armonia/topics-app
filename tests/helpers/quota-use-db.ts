/** The tables the quota readings join, with the columns they read; for the tests of both servers. */
import { Database } from "bun:sqlite";
import { projectIdForPath } from "../../shared/board";

export function quotaUseDb(path = ":memory:"): Database {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT NOT NULL DEFAULT '', path TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE worktrees (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, abs_path TEXT NOT NULL);
    CREATE TABLE people (id TEXT PRIMARY KEY, display_name TEXT NOT NULL);
    CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', session_key TEXT NOT NULL, provider TEXT, project_path TEXT, model TEXT, icon TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', timestamp TEXT NOT NULL, model TEXT, blocks TEXT, author_person_id TEXT,
      usage_prompt_tokens INTEGER, usage_completion_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER, cache_creation_1h_tokens INTEGER);
    CREATE TABLE subagents (id TEXT PRIMARY KEY, parent_session_key TEXT NOT NULL, session_key TEXT, claude_session_id TEXT, cwd TEXT NOT NULL, runtime TEXT NOT NULL DEFAULT 'claude-code', model TEXT, created_at TEXT NOT NULL);
    CREATE TABLE usage_records (id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, session_key TEXT NOT NULL, topic_id TEXT, model TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, purpose TEXT, provider TEXT,
      cache_read_tokens INTEGER, cache_creation_tokens INTEGER, cache_creation_1h_tokens INTEGER, measured INTEGER NOT NULL DEFAULT 1, project_path TEXT, author_person_id TEXT, label TEXT);
    CREATE TABLE system_chats (topic_id TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, assigned_topic_id TEXT, chat_id TEXT, channel_topic_id TEXT, node_run_id TEXT, updated_at TEXT NOT NULL DEFAULT '',
      agent_tokens INTEGER NOT NULL DEFAULT 0, agent_cache_read_tokens INTEGER NOT NULL DEFAULT 0, agent_cost_cents INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE agent_spend (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, at TEXT NOT NULL, cents INTEGER NOT NULL, unpriced_cost_tokens INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE task_attempts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, topic_id TEXT);
    CREATE TABLE claude_code_sessions (session_key TEXT PRIMARY KEY, claude_session_id TEXT NOT NULL);
    CREATE TABLE channel_recalls (session_key TEXT PRIMARY KEY);`);
  return db;
}

let nextId = 0;
export const quotaUseSeed = (db: Database) => ({
  person: (id: string, name: string) => db.run("INSERT INTO people VALUES (?, ?)", [id, name]),
  project(path: string): string {
    const id = projectIdForPath(path);
    db.run("INSERT INTO projects (id, path) VALUES (?, ?)", [id, path]);
    return id;
  },
  chat(id: string, path: string | null, o: { automatic?: boolean } = {}): string {
    db.run("INSERT INTO topics (id, name, session_key, provider, project_path) VALUES (?, ?, ?, 'topics', ?)", [id, `chat ${id}`, `sk-${id}`, path]);
    if (o.automatic) db.run("INSERT INTO system_chats VALUES (?, 'cron', '')", [id]);
    return `sk-${id}`;
  },
  ask: (sk: string, personId: string, text: string, ts: number) =>
    db.run("INSERT INTO messages (id, session_key, role, content, timestamp, author_person_id) VALUES (?, ?, 'user', ?, ?, ?)", [`u${nextId++}`, sk, text, new Date(ts).toISOString(), personId]),
  call: (sk: string, model: string | null, tokens: number, ts: number) =>
    db.run("INSERT INTO messages (id, session_key, role, timestamp, model, usage_prompt_tokens, usage_completion_tokens) VALUES (?, ?, 'assistant', ?, ?, ?, 0)", [`a${nextId++}`, sk, new Date(ts).toISOString(), model, tokens]),
});
