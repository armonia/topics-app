/**
 * Migration 20261223140500 (`chat_tool_limits`) on a synthetic db holding the
 * `topics` table of 001: a chat made before it has no limit, a list goes with
 * its chat, none is written for a chat that is not there, and one that cannot
 * be read allows nothing.
 * @covers CHAT-FORK-06
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "./helpers";
import { insertChatTools, limitedChatKeys, readChatTools } from "../../server/lib/chat-tools";

const read = (name: string) => fs.readFileSync(path.join(PROJECT_ROOT, "runtime/db/migrations", name), "utf-8");

function dbAfter(): Database {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const statement of read("001-initial.sql").split(/;\s*\n/)) {
    if (/create\s+table\s+(if\s+not\s+exists\s+)?topics\b/i.test(statement)) db.run(statement);
  }
  db.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'T', 't', 'topic:t', 'now', 'now')");
  db.run(read("20261223140500-chat-tool-limits.sql"));
  return db;
}

describe("migration 20261223140500: chat_tool_limits", () => {
  test("a chat made before it has no limit; a list, empty included, is read back as written", () => {
    const db = dbAfter();
    expect(readChatTools(db, "topic:t")).toBeNull();
    expect(limitedChatKeys(db).size).toBe(0);
    insertChatTools(db, "topic:t", [], "now");
    expect(readChatTools(db, "topic:t")).toEqual([]);
    expect([...limitedChatKeys(db)]).toEqual(["topic:t"]);
    db.close();
  });

  test("the list goes with its chat, and none is written for a chat that is not there", () => {
    const db = dbAfter();
    expect(() => insertChatTools(db, "topic:missing", ["bash"], "now")).toThrow();
    insertChatTools(db, "topic:t", ["bash"], "now");
    db.run("DELETE FROM topics");
    expect(readChatTools(db, "topic:t")).toBeNull();
    db.close();
  });

  test("no database or no table is no limit; any other failure is thrown, not taken for one", () => {
    for (const db of [undefined, null, new Database(":memory:")]) {
      expect(readChatTools(db, "topic:t")).toBeNull();
      expect(limitedChatKeys(db).size).toBe(0);
    }
    const db = new Database(":memory:");
    db.run("CREATE TABLE chat_tool_limits (session_key TEXT)");
    expect(() => readChatTools(db, "topic:t")).toThrow("no such column");
    db.close();
    expect(() => readChatTools(db, "topic:t")).toThrow();
    expect(() => limitedChatKeys(db)).toThrow();
  });

  test.each(["{broken", "{}", "3"])("a stored list that cannot be read (%s) allows nothing", (raw) => {
    const db = dbAfter();
    db.run("INSERT INTO chat_tool_limits (session_key, tools, created_at) VALUES ('topic:t', ?, 'now')", [raw]);
    expect(readChatTools(db, "topic:t")).toEqual([]);
    db.close();
  });
});
