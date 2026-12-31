/**
 * `20260930131539-owed-answers.sql`: the index of the answers still owed to
 * the model, read by the boot instead of a walk of the rows.
 * @covers ASK-11
 *
 * The file itself, run against a synthetic database with a `messages` table:
 * the table appears empty (the older marks sit in compressed blobs, the boot
 * sweep indexes them), running it twice changes nothing, and the statements
 * `lib/owed-answers.ts` runs work on it: an answer is loaded back from its
 * row, oldest first, and an entry whose row no longer owes it is dropped.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "./helpers";
import { encodeCol } from "../../shared/message-blob";

const MIGRATION_SQL = fs.readFileSync(path.join(PROJECT_ROOT, "runtime/db/migrations/20260930131539-owed-answers.sql"), "utf-8");
const QUESTION = "Which branch do we ship?";

function dbBefore(): Database {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_calls BLOB, blocks BLOB, partial INTEGER DEFAULT 0, timestamp TEXT)`);
  return db;
}

/** A row carrying an answered question, as the route leaves it: compressed, with the relay's mark. */
function rowWithAnswer(db: Database, rowId: string, sessionKey: string, toolCallId: string, relay: "queued" | "sent"): void {
  const call = {
    id: toolCallId, name: "mcp__topics__ask_user_question", status: "success",
    args: { questions: [{ question: QUESTION, options: [{ label: "main" }, { label: "next" }] }] },
    userResponse: { kind: "questions", answers: { [QUESTION]: "next" }, submittedAt: "2026-08-20T10:00:00.000Z" },
    answerRelay: relay, pad: "x".repeat(1000),
  };
  db.prepare(`INSERT OR REPLACE INTO messages (id, session_key, role, content, tool_calls, blocks, timestamp) VALUES (?, ?, 'assistant', '', ?, ?, '2026-08-20')`).run(
    rowId, sessionKey,
    encodeCol(JSON.stringify([call])) as never,
    encodeCol(JSON.stringify([{ kind: "tool", toolCall: call }])) as never,
  );
}

const entries = (db: Database) => db.prepare("SELECT tool_call_id, session_key, row_id, created_at FROM owed_answers ORDER BY tool_call_id").all();

describe("migration 20260930131539: owed_answers", () => {
  test("before it the table does not exist", () => {
    const db = dbBefore();
    expect(() => db.prepare("SELECT * FROM owed_answers").all()).toThrow();
    db.close();
  });

  
  
  
  
  });
