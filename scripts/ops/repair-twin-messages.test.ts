/** @covers CHAT-PERSIST-04 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { repairTwins } from "./repair-twin-messages";

/** `[id, parent, branch, order, millisecond]`, written in this order. */
type Line = [string, string | null, number, number, number];

function chat(lines: Line[], day = "2026-12-28"): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, parent_id TEXT, branch_index INTEGER, sort_order INTEGER, timestamp TEXT)");
  db.run("CREATE INDEX idx_messages_timestamp ON messages(timestamp)");
  db.run("CREATE TABLE active_branches (parent_id TEXT, session_key TEXT, active_branch_index INTEGER, PRIMARY KEY (parent_id, session_key))");
  for (const [id, parent, branch, order, ms] of lines) {
    db.run("INSERT INTO messages VALUES (?, 's', ?, ?, ?, ?)", [id, parent, branch, order, `${day}T10:00:00.${String(ms).padStart(3, "0")}Z`]);
  }
  return db;
}
const line = (db: Database) =>
  (db.query("SELECT id, parent_id AS p, branch_index AS b, sort_order AS o FROM messages ORDER BY sort_order, rowid").all() as { id: string; p: string | null; b: number; o: number }[])
    .map((r) => `${r.o} ${r.p ?? "-"}>${r.id}${r.b ? `/${r.b}` : ""}`);

test("twins and what hung from each of them become one line, in the order they were born", () => {
  const db = chat([["q", null, 0, 0, 0], ["late", "q", 0, 1, 9], ["early", "q", 0, 1, 5], ["a1", "late", 0, 2, 20], ["a2", "early", 0, 2, 30], ["end", "a1", 0, 3, 40]]);
  const report = repairTwins(db);
  expect([report.groupsBefore, report.groupsAfter]).toEqual([1, 0]);
  expect(line(db)).toEqual(["0 ->q", "1 q>early", "2 early>late", "3 late>a1", "4 a1>a2", "5 a2>end"]);
});

test("versions keep their numbers and the one on screen when their parent was a twin", () => {
  const db = chat([["q", null, 0, 0, 0], ["t1", "q", 0, 1, 1], ["t2", "q", 0, 1, 2], ["v0", "t1", 0, 2, 3], ["v1", "t1", 1, 3, 4], ["after", "v1", 0, 4, 5]]);
  db.run("INSERT INTO active_branches VALUES ('t1', 's', 1)");
  expect(repairTwins(db).groupsAfter).toBe(0);
  expect(line(db)).toEqual(["0 ->q", "1 q>t1", "2 t1>t2", "3 t2>v0", "4 t2>v1/1", "5 v1>after"]);
  expect(db.query("SELECT parent_id, active_branch_index FROM active_branches").values()).toEqual([["t2", 1]]);
});

test("real versions and twins older than the Rust server are not touched", () => {
  const versions = chat([["q", null, 0, 0, 0], ["v0", "q", 0, 1, 1], ["v1", "q", 1, 2, 2]]);
  const old = chat([["q", null, 0, 0, 0], ["t1", "q", 0, 1, 1], ["t2", "q", 0, 1, 2]], "2026-12-20");
  for (const db of [versions, old]) {
    const before = line(db);
    expect(repairTwins(db).rowsTouched).toBe(0);
    expect(line(db)).toEqual(before);
  }
});
