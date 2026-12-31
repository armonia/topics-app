/**
 * The spend verdict sums numbers that sit after `content` in `messages`: read
 * from the row, each heavy message costs its whole overflow chain.
 *
 * @covers DBSLOW-08
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import { spendCapVerdict, type SpendCaps } from "./native-subagent-spend";

let root = "";
const CHAT = "topic:cover-chat";
const CHILD = "topic:cover-child";
const GRAND = "topic:cover-grand";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "subagent-spend-cover-"));
  initDatabase(resolve(import.meta.dir, "../.."), root);
  const db = getDatabase();
  const addChild = db.query(
    "INSERT INTO subagents (id, parent_session_key, name, cwd, created_at, runtime, session_key, state) VALUES (?, ?, ?, '/p', ?, 'topics', ?, 'running')",
  );
  addChild.run("cover-c", CHAT, "cover-c", new Date().toISOString(), CHILD);
  addChild.run("cover-g", CHILD, "cover-g", new Date().toISOString(), GRAND);
  const addMsg = db.query(
    `INSERT INTO messages (id, session_key, role, content, blocks, timestamp, cost_cents, usage_prompt_tokens,
       usage_completion_tokens, cache_read_tokens, cache_creation_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const heavy = "x".repeat(200_000);
  let n = 0;
  for (const sk of [CHILD, GRAND]) {
    // Inside the 24 h window, outside it, and a user row that never counts.
    for (const [role, ageMs] of [["assistant", 1000], ["assistant", 48 * 3_600_000], ["user", 1000]] as const) {
      addMsg.run(`cover-${n++}`, sk, role, heavy, heavy, new Date(Date.now() - ageMs).toISOString(), 150, 1000, 100, 800, 50);
    }
  }
});
afterAll(() => { try { closeDatabase(); } catch { /* not opened */ } rmSync(root, { recursive: true, force: true }); });

/** The database, with every statement over `messages` passed through `rewrite`. */
function tapping(db: Database, rewrite: (sql: string) => string): Database {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "query") return (sql: string) => target.query(/FROM messages/.test(sql) ? rewrite(sql) : sql);
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Each ceiling alone, low enough that the detail names the amount it summed. */
const CEILINGS: SpendCaps[] = [
  { unit: "currency", child: 0.01, chain: 0 },
  { unit: "currency", child: 0, chain: 0.01 },
  { unit: "currency", child: 0, chain: 0, parent: 0.01 },
  { unit: "pct", child: 0.01, chain: 0 },
];
const verdicts = (db: Database) => CEILINGS.map((caps) => spendCapVerdict(db, CHILD, caps).detail);

describe("spend verdict over heavy messages", () => {
  test("every sum is answered by a covering index, never by the wide rows", () => {
    const db = getDatabase();
    const seen: string[] = [];
    verdicts(tapping(db, (sql) => { seen.push(sql); return sql; }));
    // One sum a ceiling, and with no quota rate read yet the tokens of the three in currency.
    expect(seen).toHaveLength(CEILINGS.length + 3);
    for (const sql of seen) {
      const params = Array.from({ length: sql.split("?").length - 1 }, () => CHILD);
      const plan = (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail);
      expect(plan.join(" | ")).toContain("USING COVERING INDEX idx_messages_spend");
    }
  });

  test("the amounts are the ones read from the rows", () => {
    const db = getDatabase();
    const indexed = verdicts(db);
    const fromRows = verdicts(tapping(db, (sql) => sql.replace("FROM messages", "FROM messages NOT INDEXED")));
    expect(indexed).toEqual(fromRows);
    // Two sessions of two assistant rows, 300 fresh and produced tokens at $1.50 each; the
    // window drops the old row of each. The ceiling in tokens carries the money summed: 1200 × 0.01 / 6.
    expect(indexed[0]).toContain("1.2 k tokens (ceiling ≈2 tokens)");
    expect(indexed[2]).toContain("600 tokens (ceiling ≈2 tokens)");
  });
});
