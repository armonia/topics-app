/**
 * Two reads that held the server's loop on 28/12 stay on their index, and still
 * answer the same rows: what a scheduled job has to deliver, and the end of a chat.
 *
 * The SQL is the one the real code runs, taken as it goes by, on the real schema.
 *
 * @covers DBSLOW-10
 * @covers CHAT-CLOSE-02
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readFollowUp, readTail } from "./close-state/reader";
import { closeDatabase, getDatabase, initDatabase } from "../scripts/lib/db/db";
import { createRunDelivery } from "./schedule/deliver/run-delivery";

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "slow-queries-"));
  initDatabase(resolve(import.meta.dir, ".."), root);
});
afterAll(() => { try { closeDatabase(); } catch { /* not opened */ } rmSync(root, { recursive: true, force: true }); });

interface Read { sql: string; params: string[]; rows: unknown[] }

/** The database, noting what every `query().all()` asked and got. */
function noting(db: Database, reads: Read[]): Database {
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (prop !== "query") return value.bind(target);
      return (sql: string) => {
        const statement = target.query(sql);
        return {
          get: (...params: string[]) => statement.get(...params),
          all: (...params: string[]) => { const rows = statement.all(...params); reads.push({ sql, params, rows }); return rows; },
        };
      };
    },
  });
}
const planOf = ({ sql, params }: Read) => (getDatabase().query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail).join(" | ");

/** The read of the runs to deliver as it was before 28/12: from the dates, over the runs of every job. */
const RUNS_FROM_THE_DATES = `SELECT r.* FROM scheduled_job_runs r JOIN scheduled_jobs j ON j.id = r.job_id
  WHERE j.deliver_json IS NOT NULL AND r.finished_at IS NOT NULL AND (r.finished_at > ? OR (r.task_id IS NOT NULL AND r.finished_at > ?))
    AND r.status IN ('ok','error','timeout','cancelled')
    AND j.awaiting_owner = 0 AND (j.deliver_since IS NULL OR r.finished_at > j.deliver_since)
    AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.key = r.id) ORDER BY r.finished_at, r.rowid`;

test("the runs to deliver are read from the jobs that deliver, and are the same ones", async () => {
  const db = getDatabase();
  const now = new Date("2026-12-28T12:00:00.000Z");
  const ago = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
  const job = (id: string, deliver: string | null, awaiting = 0, since: string | null = null) =>
    db.query(`INSERT INTO scheduled_jobs (id, name, action_json, schedule_json, deliver_json, deliver_since, awaiting_owner, enabled, created_at, updated_at)
      VALUES (?, ?, '{"kind":"command"}', '{"kind":"every","minutes":10}', ?, ?, ?, 1, ?, ?)`).run(id, id, deliver, since, awaiting, ago(500), ago(500));
  const run = (id: string, jobId: string, finishedAt: string | null, status = "ok", taskId: string | null = null) =>
    db.query(`INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, task_id, created_at, finished_at, stdout_tail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'said')`)
      .run(id, jobId, id, ago(500), status, taskId, ago(500), finishedAt);
  const OWNER = '{"to":"owner"}';
  for (const card of ["card-1", "card-2"]) db.query("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES (?, 'p', 'x', 'done', ?, ?)").run(card, ago(500), ago(500));
  job("a", OWNER); job("b", OWNER); job("no-runs", OWNER); job("silent", null); job("unsigned", OWNER, 1); job("since", OWNER, 0, ago(2));
  run("b-tie", "b", ago(1)); run("a-tie", "a", ago(1)); // the same instant, two jobs: the order they were born in
  run("a-old", "a", ago(30)); run("a-card", "a", ago(30), "ok", "card-1"); run("a-older-card", "a", ago(200), "ok", "card-2"); run("a-edge", "a", ago(24));
  run("a-open", "a", null, "running"); run("a-no-end", "a", null); run("a-skipped", "a", ago(3), "skipped"); run("a-error", "a", ago(4), "error");
  run("a-sent", "a", ago(5)); run("silent-1", "silent", ago(1)); run("unsigned-1", "unsigned", ago(1)); run("since-before", "since", ago(3)); run("since-after", "since", ago(1));
  db.query("INSERT INTO deliveries (key, kind, state, created_at, updated_at) VALUES ('a-sent', 'run', 'delivered', ?, ?)").run(ago(5), ago(5));

  const reads: Read[] = [];
  const sender = Object.assign(async () => {}, { registry: { record: () => {} } });
  await createRunDelivery({ db: noting(db, reads), now: () => now, settings: () => ({ owner: { channel: "c", chat: "o", thread: "" } }), alert: () => {}, sender } as never).sweep();

  const owed = reads.filter((r) => r.sql.includes("FROM deliveries"));
  expect(owed).toHaveLength(1);
  expect((owed[0].rows as Array<{ id: string }>).map((r) => r.id)).toEqual(["a-card", "a-error", "b-tie", "a-tie", "since-after"]);
  expect(owed[0].rows).toEqual(db.query(RUNS_FROM_THE_DATES).all(ago(24), ago(7 * 24)));
  expect(planOf(owed[0])).toContain("SEARCH r USING INDEX scheduled_job_runs_job_finished (job_id=? AND finished_at>?)");
});

test("the end of a chat is read from its order, and is the same one", () => {
  const db = getDatabase();
  const say = (id: string, order: number, at: string) =>
    db.query("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, partial, end_reason) VALUES (?, 'sk', ?, ?, ?, ?, 0, ?)")
      .run(id, order % 2 ? "assistant" : "user", `words ${id}`, at, order, order % 2 ? "done" : null);
  for (let i = 0; i < 12; i++) say(`m${i}`, i, `2026-12-28T10:00:${String(i).padStart(2, "0")}Z`);
  // The same place: the later time first, and at the same time the last one written.
  say("late", 11, "2026-12-28T10:05:00Z"); say("tie-1", 11, "2026-12-28T10:04:00Z"); say("tie-2", 11, "2026-12-28T10:04:00Z"); say("early", 11, "2026-12-28T09:00:00Z");

  const reads: Read[] = [];
  readTail(noting(db, reads), "sk", []);
  readFollowUp(noting(db, reads), "sk", null, []);
  const pages = reads.filter((r) => r.sql.includes("ORDER BY sort_order DESC"));
  expect(pages.length).toBeGreaterThanOrEqual(2);
  for (const page of pages) expect(planOf(page)).toContain("USING INDEX idx_messages_session_order (session_key=?)");

  const { sql } = pages[0];
  const free = sql.replace(" INDEXED BY idx_messages_session_order", "");
  expect(free).not.toBe(sql);
  for (const [limit, offset] of [[3, 0], [3, 2], [6, 3], [60, 0], [5, 100]]) expect(db.query(sql).all("sk", limit, offset)).toEqual(db.query(free).all("sk", limit, offset));
  expect((db.query(sql).all("sk", 6, 0) as Array<{ content: string }>).map((r) => r.content)).toEqual(["late", "tie-2", "tie-1", "m11", "early", "m10"].map((id) => `words ${id}`));
  expect(db.query(sql).all("nobody", 3, 0)).toEqual([]);
});
