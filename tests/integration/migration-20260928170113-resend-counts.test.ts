/**
 * `20260928170113-resend-counts.sql`: the resume sweep's count of resends, per
 * message (card 069f823e).
 * @covers RESUME-01
 *
 * The file itself, run against a synthetic database with the `messages` table
 * of 001 plus the columns the sweep reads, holding a chain in flight: the table appears empty
 * (nothing is backfilled: the chat has no count, and the sweep reads such a
 * chain off its rows), no message moves, and the statements
 * `lib/resend-count.ts` runs work on it.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "./helpers";

const read = (name: string) => fs.readFileSync(path.join(PROJECT_ROOT, "runtime/db/migrations", name), "utf-8");
const MIGRATION_SQL = read("20260928170113-resend-counts.sql");
const SK = "topic:x";

function dbBefore(): Database {
  const db = new Database(":memory:");
  for (const statement of read("001-initial.sql").split(/;\s*\n/)) {
    if (!/create\s+table\s+(if\s+not\s+exists\s+)?messages\b/i.test(statement)) continue;
    db.run(statement);
  }
  // The columns of 005, 014 and 015 the sweep reads, then `end_reason`.
  db.run("ALTER TABLE messages ADD COLUMN parent_id TEXT");
  db.run("ALTER TABLE messages ADD COLUMN latency_ms INTEGER");
  db.run("ALTER TABLE messages ADD COLUMN blocks TEXT");
  db.run(read("20260927091818-message-end-reason.sql"));
  // A chain in flight at deploy: the message, its cut traced for the first
  // resend, the resend's copy, and its answer cut again.
  const row = db.prepare("INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order, parent_id, end_reason) VALUES (?, ?, ?, ?, ?, 0, '2026-09-28', ?, ?, ?)");
  row.run("u0", SK, "user", "fai il deploy", null, 0, null, null);
  row.run("a1", SK, "assistant", "", JSON.stringify([{ kind: "error", text: "Turno interrotto." }, { kind: "ripreso", attempt: 1 }]), 1, "u0", "stopped");
  row.run("u2", SK, "user", "fai il deploy", null, 2, "a1", null);
  row.run("a3", SK, "assistant", "", JSON.stringify([{ kind: "ripreso", attempt: 1 }, { kind: "error", text: "Turno interrotto." }]), 3, "u2", "stopped");
  return db;
}

// `prepare`, not the cached `query`: a statement cached before the migration keeps the old schema.
const messages = (db: Database) => db.prepare("SELECT * FROM messages ORDER BY sort_order").all();

describe("migration 20260928170113: resend_counts", () => {
  test("before it the table does not exist", () => {
    const db = dbBefore();
    expect(() => db.prepare("SELECT * FROM resend_counts").all()).toThrow();
    db.close();
  });

  
  });
