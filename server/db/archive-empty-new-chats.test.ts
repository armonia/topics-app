import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';

const SQL = readFileSync(new URL('./migrations/20261221002240-archive-empty-new-chats.sql', import.meta.url), 'utf8');

function seed() {
  const db = new Database(':memory:');
  db.run(`CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, name TEXT, archived INTEGER DEFAULT 0, initial_message TEXT)`);
  db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT)`);
  for (const t of ['provider_sessions', 'claude_code_sessions', 'codex_sessions', 'muse_sessions']) {
    db.run(`CREATE TABLE ${t} (session_key TEXT)`);
  }
  const add = (id: string, name = 'New Chat', initial: string | null = null) =>
    db.run('INSERT INTO topics (id, session_key, name, initial_message) VALUES (?,?,?,?)', [id, `sk-${id}`, name, initial]);
  add('empty');
  add('named', 'Fix login');
  add('withMessage');
  db.run(`INSERT INTO messages VALUES ('m1', 'sk-withMessage')`);
  add('withSession');
  db.run(`INSERT INTO provider_sessions VALUES ('sk-withSession')`);
  add('withClaude');
  db.run(`INSERT INTO claude_code_sessions VALUES ('sk-withClaude')`);
  add('withInitial', 'New Chat', 'hello');
  return db;
}

describe('migration: archive empty New Chat topics', () => {
  test('archives only the ones proven empty, reversibly', () => {
    const db = seed();
    db.exec(SQL);
    const archived = (db.query('SELECT id FROM topics WHERE archived = 1').all() as { id: string }[]).map((r) => r.id);
    expect(archived).toEqual(['empty']);
    expect((db.query('SELECT COUNT(*) AS c FROM topics').get() as { c: number }).c).toBe(6);
  });
  test('is idempotent', () => {
    const db = seed();
    db.exec(SQL);
    db.exec(SQL);
    expect((db.query('SELECT COUNT(*) AS c FROM topics WHERE archived = 1').get() as { c: number }).c).toBe(1);
  });
});
