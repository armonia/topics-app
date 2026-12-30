#!/usr/bin/env bun
/**
 * What the card list costs on a board of 500 cards, with 60 and with 500 of them in review, and how much of it each
 * query takes. In-memory database, the real migration chain: `bun scripts/bench/review-list.ts [--queries]`.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { runMigrations } from "../../server/db";
import { createTaskService } from "../../server/services/tasks";

const CARDS = 500;
const COMMENTS = 20;
const WARM_UP = 10;
const TIMED = 40;
const SHA = "a".repeat(40);
const OTHERS = ["todo", "in_progress", "backlog", "done"];

function build(inReview: number): Database {
  const db = new Database(":memory:");
  const say = console.log;
  console.log = () => undefined;
  try { runMigrations(db, join(import.meta.dir, "../..")); } finally { console.log = say; }
  db.run("PRAGMA foreign_keys = OFF");
  const bar = [{ name: "unit", cmd: "bun test" }, { name: "lint", cmd: "bun lint" }];
  db.run("INSERT INTO board_settings (project_id, dispatch_auto_merge, review_checks) VALUES ('p', 1, ?)", [JSON.stringify(bar)]);
  const at = (min: number) => new Date(Date.UTC(2026, 11, 20, 8) + min * 60_000).toISOString();
  const checks = JSON.stringify(bar.map((c) => ({ ...c, ok: true, code: 0, ms: 1, timedOut: false, tail: "x".repeat(1500) })));
  db.transaction(() => {
    for (let i = 0; i < CARDS; i++) {
      const review = i < inReview;
      db.run(
        `INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at, review_at, delivery_branch, delivery_commit, checks_state, checks_commit, checks_json)
         VALUES (?, 'p', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [`t${i}`, `card ${i}`, "d".repeat(2500), review ? "review" : OTHERS[i % OTHERS.length]!, at(i), at(i),
          ...(review ? [at(i + 5), `b${i}`, SHA, "pass", SHA, checks] : [null, null, null, null, null, null])],
      );
      for (let c = 0; c < COMMENTS; c++) {
        db.run("INSERT INTO task_comments (id, task_id, author, content, created_at, kind) VALUES (?, ?, ?, ?, ?, ?)", [
          `c${i}-${c}`, `t${i}`, c % 5 === 0 ? "user" : c % 3 === 0 ? "system" : "agent:0123456789",
          "word ".repeat(120), at(i + c / 10), c % 3 === 0 ? "service" : "comment",
        ]);
      }
    }
  })();
  return db;
}

/** Adds up the time of every query this database runs, by its text. */
function timeQueries(db: Database): Map<string, number> {
  const spent = new Map<string, number>();
  const query = db.query.bind(db);
  db.query = ((sql: string) => new Proxy(query(sql), {
    get(statement, name) {
      const member = Reflect.get(statement, name, statement) as unknown;
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => {
        const start = performance.now();
        const answer = member.apply(statement, args) as unknown;
        const key = sql.replace(/\s+/g, " ").trim().slice(0, 120);
        spent.set(key, (spent.get(key) ?? 0) + performance.now() - start);
        return answer;
      };
    },
  })) as typeof db.query;
  return spent;
}

for (const inReview of [60, CARDS]) {
  const db = build(inReview);
  // Before the first read: the statements a read compiles are kept, and later ones never pass through `query` again.
  const spent = process.argv.includes("--queries") ? timeQueries(db) : null;
  const svc = createTaskService(db);
  const list = () => svc.list({ scope: "project", projectId: "p", rootsOnly: true });
  for (let i = 0; i < WARM_UP; i++) list();
  const ms: number[] = [];
  for (let i = 0; i < TIMED; i++) { const start = performance.now(); list(); ms.push(performance.now() - start); }
  ms.sort((a, b) => a - b);
  console.log(`${list().length} cards, ${inReview} in review: min ${ms[0]!.toFixed(2)} ms, median ${ms[TIMED / 2]!.toFixed(2)} ms, p95 ${ms[TIMED * 0.95]!.toFixed(2)} ms, ${JSON.stringify(list()).length} bytes`);
  const written = performance.now();
  for (let i = 0; i < 250; i++) svc.addComment({ taskId: "t0", author: "agent:0123456789", content: `step ${i} `.repeat(40) });
  console.log(`  a comment on a card in review: ${((performance.now() - written) / 250).toFixed(2)} ms`);
  if (spent) {
    spent.clear();
    for (let i = 0; i < TIMED; i++) list();
    for (const [sql, total] of [...spent].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`  ${(total / TIMED).toFixed(2)} ms  ${sql}`);
  }
  db.close();
}
