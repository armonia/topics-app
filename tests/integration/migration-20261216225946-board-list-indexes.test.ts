/**
 * `20261216225946-board-list-indexes.sql`: the two partial indexes that let the
 * project board list stop walking a whole set to keep a handful.
 * @covers FEEDCOST-02
 *
 * The file runs on the real schema (every migration before it), on the SQL the
 * task service really prepares, captured at `prepare`. Checked:
 * - the slides read and the estimate-history read take their index;
 * - the board list answers the same JSON, byte for byte, before and after;
 * - two slides written in the same millisecond keep the order they were
 *   written in (the covering index alone would hand them over by path);
 * - no other statement of the service changes plan;
 * - running it twice changes nothing.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { PROJECT_ROOT } from "./helpers";
import { initDatabase, closeDatabase, refreshPlannerStats } from "../../scripts/lib/db/db";
import { createTaskService } from "../../server/services/tasks";
import type { ListTasksInput } from "../../server/services/task-shapes";

const NAME = "20261216225946-board-list-indexes.sql";
const MIGRATION_SQL = readFileSync(join(PROJECT_ROOT, "runtime/db/migrations", NAME), "utf-8");
const BOARD: ListTasksInput = {
  scope: "project", projectId: "p", rootsOnly: true, includeOrphanSubtasks: true,
  includeChildBoards: true, archived: false, doneLimit: 20, keepReadDone: true,
};

let tmpRoot: string | null = null;
let savedDataDir: string | undefined;

afterEach(() => {
  try { closeDatabase(); } catch { /* already closed */ }
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = null;
  if (savedDataDir !== undefined) process.env.DATA_DIR = savedDataDir;
  savedDataDir = undefined;
});

/** A board on the real schema, without this migration: closed cards with agent time, threads with media. */
function dbBefore(): Database {
  // The DB is a process singleton: close whatever an earlier file left open.
  closeDatabase();
  savedDataDir = process.env.DATA_DIR;
  delete process.env.DATA_DIR;
  tmpRoot = mkdtempSync(join(tmpdir(), "board-list-indexes-"));
  const migDir = join(tmpRoot, "runtime", "db", "migrations");
  mkdirSync(migDir, { recursive: true });
  const realMigDir = join(PROJECT_ROOT, "runtime", "db", "migrations");
  for (const f of readdirSync(realMigDir)) {
    if (f.endsWith(".sql") && f !== NAME) writeFileSync(join(migDir, f), readFileSync(join(realMigDir, f), "utf-8"));
  }
  const db = initDatabase(tmpRoot);
  const task = db.prepare(
    `INSERT INTO tasks (id, project_id, text, status, archived, parent_task_id, created_at, updated_at, completed_at, agent_ms, kanban_order)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
  );
  const comment = db.prepare("INSERT INTO task_comments (id, task_id, author, content, created_at, media, kind) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString();
  db.transaction(() => {
    for (let i = 0; i < 400; i++) {
      const board = i % 4 === 0 ? "q" : "p";
      task.run(`d${i}`, board, `card ${i}`, "done", null, at(i), at(i), i % 9 ? at(i) : null, i % 3 ? 60_000 + i : 0, i);
      for (let c = 0; c < 12; c++) {
        const media = c === 5 && i % 7 === 0 ? JSON.stringify([`/media/d${i}-${c}.png`]) : null;
        comment.run(`c${i}-${c}`, `d${i}`, c % 3 ? "system" : "user", `note ${c} of ${i}`, at(i + c), media, c % 2 ? "service" : "comment");
      }
    }
    task.run("open", "p", "open", "in_progress", null, at(1), at(500), null, 0, 900);
    task.run("rev", "p", "rev", "review", null, at(1), at(501), null, 0, 901);
    // Two slides in the same millisecond, the first written with the later path.
    comment.run("tie-1", "rev", "agent", "first shot", at(600), JSON.stringify(["/media/z-first.png"]), "comment");
    comment.run("tie-2", "rev", "agent", "second shot", at(600), JSON.stringify(["/media/a-second.png"]), "comment");
  })();
  return db;
}

function captureSql(db: Database, fn: () => void): string[] {
  const seen: string[] = [];
  const origPrepare = db.prepare.bind(db);
  const origQuery = db.query.bind(db);
  (db as unknown as { prepare: (s: string) => unknown }).prepare = (sql: string) => { seen.push(sql); return origPrepare(sql); };
  (db as unknown as { query: (s: string) => unknown }).query = (sql: string) => { seen.push(sql); return origQuery(sql); };
  try { fn(); } finally {
    (db as unknown as { prepare: typeof origPrepare }).prepare = origPrepare;
    (db as unknown as { query: typeof origQuery }).query = origQuery;
  }
  return seen;
}

const planText = (db: Database, sql: string) =>
  (db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(" / ");

function boardStatements(db: Database): string[] {
  const svc = createTaskService(db, { fileExists: () => false });
  return captureSql(db, () => { svc.list(BOARD); });
}

/** The statements several service calls prepare, the board list among them, deduplicated. */
function serviceStatements(db: Database): string[] {
  const svc = createTaskService(db, { fileExists: () => false });
  const sqls = captureSql(db, () => {
    svc.list(BOARD);
    svc.list({ scope: "all", rootsOnly: true, includeOrphanSubtasks: true, doneLimit: 120 });
    svc.list({ scope: "project", projectId: "p" });
    svc.list({ scope: "project", projectId: "p", status: "done" });
    svc.countDone(BOARD);
    svc.listLandingAuditCandidates();
    svc.get("d7");
  });
  return [...new Set(sqls)].filter((s) => /^\s*(SELECT|WITH)/i.test(s));
}

describe("migration 20261216225946: idx_task_comments_media, idx_tasks_agent_history", () => {
  test("before it, the slides are read off every comment and the history off every closed card", () => {
    const db = dbBefore();
    const sqls = boardStatements(db);
    const slides = sqls.find((s) => s.includes("media IS NOT NULL"))!;
    expect(planText(db, slides)).toContain("idx_task_comments_task (task_id=?)");
    const list = sqls.find((s) => s.startsWith("SELECT id, project_id"))!;
    expect(planText(db, list)).not.toContain("idx_tasks_agent_history");
  });

  test("after it, both reads take their index, with and without stats", () => {
    const db = dbBefore();
    db.run(MIGRATION_SQL);
    // Read once: the service keeps its statements, so a second list prepares none of them again.
    const sqls = boardStatements(db);
    for (const withStats of [false, true]) {
      if (withStats) refreshPlannerStats(db);
      const slides = sqls.find((s) => s.includes("media IS NOT NULL"))!;
      expect(planText(db, slides)).toContain("SEARCH task_comments USING COVERING INDEX idx_task_comments_media (task_id=?)");
      const list = sqls.find((s) => s.startsWith("SELECT id, project_id"))!;
      // Board `p` has no merged child: one ordered walk, no ROW_NUMBER().
      expect(planText(db, list).match(/SEARCH tasks USING INDEX idx_tasks_agent_history \(project_id=\?\)/g)).toHaveLength(1);
    }
  });

  test("the board list answers the same JSON, and the slides of one millisecond keep their writing order", () => {
    const db = dbBefore();
    const svc = createTaskService(db, { fileExists: () => false });
    const answer = () => JSON.stringify(svc.list(BOARD));
    const before = answer();
    db.run(MIGRATION_SQL);
    refreshPlannerStats(db);
    expect(answer()).toBe(before);
    const rev = svc.list(BOARD).find((t) => t.id === "rev") as { previewImages?: string[] };
    expect(rev.previewImages).toEqual(["/media/z-first.png", "/media/a-second.png"]);
  });

  test("no other statement of the service changes plan", () => {
    const db = dbBefore();
    refreshPlannerStats(db);
    const statements = serviceStatements(db);
    const before = new Map(statements.map((s) => [s, planText(db, s)]));
    db.run(MIGRATION_SQL);
    refreshPlannerStats(db);
    const changed = statements.filter((s) => planText(db, s) !== before.get(s));
    expect(changed.length).toBeGreaterThan(0);
    for (const s of changed) expect(s.includes("media IS NOT NULL") || s.includes("agent_ms > 0")).toBe(true);
  });

  test("running it twice changes nothing", () => {
    const db = dbBefore();
    db.run(MIGRATION_SQL);
    db.run(MIGRATION_SQL);
    const idx = db.query(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_task_comments_media', 'idx_tasks_agent_history')",
    ).all();
    expect(idx).toHaveLength(2);
  });
});
