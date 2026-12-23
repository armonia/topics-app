/**
 * The stats of a person and the reads of the open scheduled runs stay on their
 * indexes: read from the rows, both walk the whole history.
 *
 * @covers DBSLOW-09
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "./db";
import { statistichePersona } from "./lib/person-stats";
import { createAgentAction } from "./schedule/agent-action";
import { createCommandAction } from "./schedule/command-action";
import { fakeRunner } from "./schedule/command-test-support";
import { createScheduleEngine } from "./schedule/engine";

let root = "";
const AUTHOR = "person-heavy";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "person-stats-plans-"));
  initDatabase(resolve(import.meta.dir, ".."), root);
  getDatabase().query("INSERT INTO people (id, display_name, created_at, updated_at) VALUES (?, ?, 0, 0)").run(AUTHOR, "Heavy Author");
  const add = getDatabase().query(
    `INSERT INTO messages (id, session_key, role, content, timestamp, parent_id, author_person_id,
       usage_prompt_tokens, usage_completion_tokens, cost_cents) VALUES (?, 'topic:stats', ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const heavy = "x".repeat(200_000);
  for (const n of [1, 2]) {
    add.run(`prompt-${n}`, "user", heavy, `2026-01-0${n}T00:00:00.000Z`, null, AUTHOR, null, null, null);
    add.run(`reply-${n}`, "assistant", heavy, `2026-01-0${n}T00:00:01.000Z`, `prompt-${n}`, null, 1000, 100, 150);
  }
});
afterAll(() => { try { closeDatabase(); } catch { /* not opened */ } rmSync(root, { recursive: true, force: true }); });

/** The database, noting every statement that goes through it. */
function tapping(db: Database, seen: string[]): Database {
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (prop !== "query" && prop !== "prepare") return value.bind(target);
      return (sql: string) => { seen.push(sql); return value.call(target, sql); };
    },
  });
}

function plan(sql: string): string {
  const params = Array.from({ length: sql.split("?").length - 1 }, () => AUTHOR);
  const rows = getDatabase().query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows.map((r) => r.detail).join(" | ");
}

describe("person stats over heavy messages", () => {
  test("counted and summed from covering indexes, with the numbers of the rows", () => {
    const seen: string[] = [];
    const stats = statistichePersona(tapping(getDatabase(), seen), AUTHOR);
    expect(stats).toEqual({ prompts: 2, inputTokens: 2000, outputTokens: 200, costCents: 300, ultimoPrompt: "2026-01-02T00:00:00.000Z" });
    expect(seen).toHaveLength(2);
    expect(plan(seen[0]!)).toContain("USING COVERING INDEX idx_messages_person_prompts");
    expect(plan(seen[1]!)).toContain("USING COVERING INDEX idx_messages_person_prompts");
    expect(plan(seen[1]!)).toContain("USING COVERING INDEX idx_messages_reply_usage");
  });
});

describe("open scheduled runs", () => {
  test("tick and sweeps never scan the run history", () => {
    const seen: string[] = [];
    const db = tapping(getDatabase(), seen);
    const door = { closeIfOpen: () => false } as never;
    const command = createCommandAction(db, door, { runner: fakeRunner().runner, projectPath: () => null });
    const engine = createScheduleEngine(db, { executors: { command: command.executor } });
    engine.tick();
    createAgentAction(db, door, {} as never).executor.sweep?.(new Date());
    const reads = seen.filter((sql) => /^\s*SELECT[\s\S]*FROM scheduled_job_runs r JOIN scheduled_jobs/.test(sql));
    expect(reads.length).toBeGreaterThanOrEqual(3);
    for (const sql of reads) expect(plan(sql)).toContain("USING INDEX scheduled_job_runs_open");
  });
});
