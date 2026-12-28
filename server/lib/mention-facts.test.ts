/**
 * What a mention tells the engine depends on who wrote it (`mention-facts.ts`).
 *
 * @covers MENTION-02
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectIdForPath } from "../services/tasks";
import { citedFilesBlock, toldWithMentions } from "./mention-facts";

function board(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE tasks (id TEXT, text TEXT, status TEXT, description TEXT, project_id TEXT, archived INTEGER, assigned_topic_id TEXT, updated_at TEXT)");
  db.run("CREATE TABLE task_comments (task_id TEXT, author TEXT, content TEXT)");
  const add = db.prepare("INSERT INTO tasks VALUES (?, ?, 'todo', ?, ?, 0, NULL, '')");
  add.run("here", "Card of this project", "local words", projectIdForPath("/p/app"));
  add.run("there", "[claude] Porto al verde", "other words", projectIdForPath("/p/other"));
  return db;
}

const chat = { topicId: "c1", projectPath: "/p/app" };
const text = "vedi [@(claude) Porto al verde](/tab/task/there) e [@Card of this project](/tab/task/here)";

describe("who wrote decides what is told", () => {
  test("a person gets another project's card with its content, and their own card by id", () => {
    const told = toldWithMentions(board(), text, { kind: "person" }, chat);
    expect(told).toContain('- card "[claude] Porto al verde" (task_id: there): it is on another project\'s board');
    expect(told).toContain("    other words");
    expect(told).toContain("(task_id: here): read it with get_task");
    expect(told).not.toContain("local words");
  });

  test("a message the machine composed carries no card content", () => {
    expect(toldWithMentions(board(), text, { kind: "machine" }, chat)).not.toContain("other words");
  });

  test("a channel sender who is not the owner is told nothing", () => {
    expect(toldWithMentions(board(), text, { kind: "outsider" }, chat)).toBe(text);
  });
});

describe("files cited in a pass with no tools", () => {
  test("the content travels, cut at ten thousand characters, only where reading is allowed", () => {
    const dir = mkdtempSync(join(tmpdir(), "cited-"));
    writeFileSync(join(dir, "long.ts"), "a".repeat(10_001));
    const link = `[@long.ts](/mention/file${dir}/long.ts) [@passwd](/mention/file/etc/passwd)`;
    const block = citedFilesBlock([link], (path) => (path.startsWith(dir) ? path : null));
    rmSync(dir, { recursive: true, force: true });
    expect(block).toContain(`<file path="${dir}/long.ts">\n${"a".repeat(10_000)}\n...(truncated)\n</file>`);
    expect(block).toContain('<file path="/etc/passwd">\n(Error reading file)\n</file>');
  });
});
