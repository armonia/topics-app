/**
 * @covers FEEDCOST-02
 *
 * The size and latency bar of the project board list.
 *
 * Real database, 2026-12-15: 8,964 tasks, and one project answered 5,188,823
 * bytes for 2,102 rows (2,041 `done`). This test rebuilds that shape in memory
 * with the real task service reading it, and holds the capped list
 * (`?doneLimit=120`, every row through `toProjectListTask`) to a byte budget
 * and its queries to the plans that keep it cheap. No network, no file: it runs
 * in CI.
 *
 * NO TIME ASSERTION, on purpose. The same build measured p95 26 ms on an idle
 * node and 266 ms on a Mac at load 18: a 60 ms bar here would be a random red on
 * any busy runner. A slow regression is caught deterministically by the
 * EXPLAIN QUERY PLAN tests below; the real latency is measured end to end from
 * the client to a remote primary (F0.2 of `nodo-principale-a-mano`). The timing
 * is still printed, as a log line.
 */
import { test, expect, describe, beforeAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Database } from "bun:sqlite";
import { freshDb, svc } from "../services/tasks-test-db";
import { migrationIndexStatements } from "../db/migration-indexes-test-support";
import { refreshPlannerStats } from "../db";
import type { TaskService } from "../services/tasks-service-types";
import { boardIdOfRow } from "../../shared/project-family";
import { PROJECT_LIST_OMITTED_TASK_FIELDS } from "../../shared/board-feed";
import { boardListBody, type BoardListQuery } from "./board-list";
import { createListQueries } from "../services/tasks/list-filter";
import { RANK_QUEUE_SQL } from "../services/tasks/shared-card-read";
import { UNASSIGNED_PROJECT_ID } from "../services/tasks/shared-constants";
import type { ListTasksInput } from "../services/task-shapes";
import { HISTORY_CAP } from "../../shared/task-countdown";

const BIG_PATH = "/w/Shop/big-app";
const CHILD_PATH = "/w/Shop/big-app-modules";
const BIG = boardIdOfRow({ path: BIG_PATH });
const CHILD = boardIdOfRow({ path: CHILD_PATH });
const DONE_LIMIT = 120;
const BIG_ROOTS = 2100;
const BIG_OPEN = 60;
const CHILD_DONE = 300;
const OTHER_PROJECTS = 12;
const OTHER_PER_PROJECT = 450;

const BYTE_BUDGET_GZ = 300 * 1024;
// Measured 454,183 bytes raw (30,443 gzip) for 231 rows, 42 of them closed cards
// past the newest DONE_LIMIT (estimate history 38, undelivered 3, open-step
// parent 1); a field put back on every row, or the done cap gone, crosses it.
const BYTE_BUDGET_RAW = 512 * 1024;

/**
 * Shares measured read-only on the real database (2026-12-16: 8,991 tasks,
 * 3,581 live closed roots). They decide which closed cards ride the cap on top
 * of the N most recent (`keepReadDone`, list-filter.ts):
 *  - agent time on a closed root: 1,324 of 2,045 on the biggest board, 1,794 of
 *    3,581 overall; on closed steps 2 of 681, so steps carry none;
 *  - landing state of a closed root on the biggest board: landed 1,091,
 *    unaudited 587, unverifiable 299, superseded 68 of 2,045;
 *  - undelivered (`unlanded` with a delivery commit): 6 of 8,782 closed rows;
 *  - closed parent of an open step: 1 of 3,581 closed roots.
 */
const AGENT_TIME_SHARE_BIG = 1324 / 2045;
const AGENT_TIME_SHARE = 1794 / 3581;
const LANDING_SHARES: Array<[string | null, number]> = [["landed", 1091 / 2045], [null, 587 / 2045], ["unverifiable", 299 / 2045], ["superseded", 68 / 2045]];
const UNLANDED_SHARE = 6 / 8782;
const OPEN_STEP_PARENT_SHARE = 1 / 3581;

const STATUSES = ["backlog", "todo", "in_progress", "review"] as const;
const LABELS = ["bugfix", "feature", "chore", "misura", "visibile", "decisione"];
const BASE_MS = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (minutes: number) => new Date(BASE_MS + minutes * 60_000).toISOString();

/** Deterministic pseudo-random, so two runs build the same database. */
function seededRandom(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
const rand = seededRandom(42);
const between = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const WORDS = "board card agent worktree delivery review landing preview branch commit session checks queue merge status label".split(" ");
function prose(chars: number): string {
  let out = "";
  while (out.length < chars) out += WORDS[between(0, WORDS.length - 1)] + (rand() < 0.1 ? ".\n" : " ");
  return out.slice(0, chars);
}

interface Built { db: Database; s: TaskService; total: number; buildMs: number; bigDone: number; childDone: number }

function build(): Built {
  const t0 = performance.now();
  const db = freshDb();
  db.run("DROP TABLE projects");
  db.run(`CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, path TEXT NOT NULL,
    color TEXT, icon TEXT, archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  db.run(readFileSync(join(import.meta.dir, "../db/migrations/20261124110000-projects-parent-merge.sql"), "utf8"));
  // Every index the migrations build on the tables the list reads, taken from the
  // migration files: a hand-copied subset left `task_comments` with none, and the
  // timing below measured full scans the real database never does.
  for (const ddl of migrationIndexStatements(["tasks", "task_comments", "task_labels"])) db.run(ddl);
  // The collaborator identities the list resolves (`withSubtaskCounts`): without
  // them its guest-writer read fails and is skipped, and its plan goes unseen.
  db.run("CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT, person_id TEXT)");
  db.run("CREATE TABLE people (id TEXT PRIMARY KEY, display_name TEXT)");
  const addProject = db.prepare("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES (?, ?, ?, ?, 't', 't')");
  addProject.run("row-big", "big-app", "big-app", BIG_PATH);
  addProject.run("row-child", "big-app-modules", "big-app-modules", CHILD_PATH);
  db.run("UPDATE projects SET parent_id = 'row-big', merge_mode = 'accorpa' WHERE id = 'row-child'");

  const insertTask = db.prepare(`INSERT INTO tasks (
    id, project_id, text, description, status, priority, kanban_order, created_at, completed_at, updated_at,
    parent_task_id, delivery_branch, delivery_commit, preview_image, past_delivery_branches, prior_branch,
    prior_commit, done_actor, created_source, model_effort, claude_task_id, chat_id, agent_ms, landing_state
  ) VALUES (?, ?, ?, ?, ?, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertLabel = db.prepare("INSERT INTO task_labels (task_id, label, source, created_at) VALUES (?, ?, 'human', 't')");
  const insertComment = db.prepare("INSERT INTO task_comments (id, task_id, author, content, created_at) VALUES (?, ?, 'agent', ?, ?)");
  let n = 0;
  let bigDone = 0;
  let childDone = 0;

  const landingState = (): string | null => {
    let roll = rand();
    for (const [state, share] of LANDING_SHARES) if ((roll -= share) < 0) return state;
    return null;
  };
  const addTask = (projectId: string, status: string, completedMin: number | null, parent: string | null = null): string => {
    const id = `t${++n}`;
    const done = status === "done";
    const delivered = done && parent === null;
    const timedShare = projectId === BIG ? AGENT_TIME_SHARE_BIG : AGENT_TIME_SHARE;
    const agentMs = delivered && rand() < timedShare ? between(60_000, 3_600_000) : 0;
    const landing = delivered ? (rand() < UNLANDED_SHARE ? "unlanded" : landingState()) : null;
    insertTask.run(
      id, projectId, prose(between(40, 200)), prose(between(200, 6000)), status, n, iso(n), done ? iso(completedMin ?? n) : null, iso(completedMin ?? n),
      parent,
      delivered ? `task/${id}-${prose(30).replace(/\W+/g, "-")}` : null,
      delivered ? "a".repeat(40) : null,
      delivered ? `/media/previews/${id}-${"x".repeat(60)}.png` : null,
      delivered ? JSON.stringify(Array.from({ length: between(1, 6) }, (_, i) => `task/old-${id}-${i}-${"y".repeat(40)}`)) : null,
      delivered ? `task/prior-${id}` : null,
      delivered ? "b".repeat(40) : null,
      done ? "agent" : null, "interface", "high", `claude-${id}`, `chat-${id}`, agentMs, landing,
    );
    if (rand() < 0.35) {
      const pick = Array.from(new Set([LABELS[between(0, 5)], LABELS[between(0, 5)]]));
      for (const l of pick) insertLabel.run(id, l);
    }
    if (rand() < 0.4) {
      const count = rand() < 0.15 ? between(5, 20) : between(1, 3);
      for (let c = 0; c < count; c++) insertComment.run(`c${id}-${c}`, id, prose(between(100, 1500)), iso(n));
    }
    return id;
  };

  db.run("BEGIN");
  // Big project: done roots close on even minutes, the open ones are spread over four columns.
  for (let i = 0; i < BIG_ROOTS - BIG_OPEN; i++) { addTask(BIG, "done", i * 2); bigDone++; }
  for (let i = 0; i < BIG_OPEN; i++) addTask(BIG, STATUSES[i % STATUSES.length], null);
  // Steps of some roots: a step never renders as its own card.
  for (let i = 0; i < 300; i++) addTask(BIG, "done", i * 2, `t${i + 1}`);
  // Closed parents of open steps, at the real share, among the oldest roots.
  const openStepParents = Math.max(1, Math.round(OPEN_STEP_PARENT_SHARE * (BIG_ROOTS - BIG_OPEN)));
  for (let i = 0; i < openStepParents; i++) addTask(BIG, "todo", null, `t${i + 1}`);
  // Merged child: its done cards close on odd minutes, interleaved with the parent's newest.
  for (let j = 0; j < CHILD_DONE; j++) { addTask(CHILD, "done", j * 14 + 1); childDone++; }
  for (let j = 0; j < 8; j++) addTask(CHILD, STATUSES[j % STATUSES.length], null);
  // The rest of the database: other projects, mostly closed.
  for (let p = 0; p < OTHER_PROJECTS; p++) {
    for (let i = 0; i < OTHER_PER_PROJECT; i++) addTask(`other-${p}`, i % 12 === 0 ? "todo" : "done", i);
  }
  // Filler up to the size of the real database.
  while (n < 9000) addTask("other-0", "done", n);
  db.run("COMMIT");
  // Production reads with planner stats on `tasks` (written a minute after boot and
  // kept in the file): without them SQLite walks idx_tasks_archived for most reads.
  refreshPlannerStats(db);
  return { db, s: svc(db), total: n, buildMs: performance.now() - t0, bigDone, childDone };
}

const gz = (body: string) => gzipSync(body, { level: 6 }).byteLength;
const query = (doneLimit: number | undefined): BoardListQuery => ({
  projectId: BIG, status: undefined, labels: undefined, archived: false, doneLimit,
});
/** What the route sends: the body, serialized and compressed. */
function respond(s: TaskService, doneLimit: number | undefined) {
  const json = JSON.stringify(boardListBody(s, query(doneLimit)));
  return { json, zipped: gz(json) };
}
const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];

interface ListRow { id: string; status: string; projectId: string; agentMs: number; parentTaskId?: string | null; landingState?: string | null; deliveryCommit?: string | null }

/** The ids of the DONE_LIMIT most recently closed roots of the board family. */
function newestDone(): string[] {
  return (built.db.query(
    `SELECT id FROM tasks WHERE project_id IN (?, ?) AND status = 'done' AND parent_task_id IS NULL AND archived = 0
      ORDER BY COALESCE(completed_at, updated_at) DESC LIMIT ?`,
  ).all(BIG, CHILD, DONE_LIMIT) as Array<{ id: string }>).map((r) => r.id);
}

/**
 * The closed rows of a capped list past the newest DONE_LIMIT, by the reason
 * they ride (list-filter.ts, `keepReadDone`); `other` must stay empty.
 */
function ridersOf(rows: ListRow[]) {
  const newest = new Set(newestDone());
  const openParents = new Set(rows.filter((r) => r.status !== "done" && r.parentTaskId).map((r) => r.parentTaskId));
  const past = rows.filter((r) => r.status === "done" && !newest.has(r.id));
  const undelivered = past.filter((r) => r.landingState === "unlanded" && !!r.deliveryCommit);
  const parents = past.filter((r) => !undelivered.includes(r) && openParents.has(r.id));
  const history = past.filter((r) => !undelivered.includes(r) && !parents.includes(r) && r.agentMs > 0);
  const other = past.filter((r) => !undelivered.includes(r) && !parents.includes(r) && !history.includes(r));
  return { undelivered, parents, history, other };
}

let built: Built;
let capped: { tasks: any[]; doneTotal?: number };
const stats: Record<string, number> = {};

beforeAll(() => { built = build(); }, 60_000);

describe("project board list size", () => {
  beforeAll(() => {
    capped = boardListBody(built.s, query(DONE_LIMIT)) as any;

    const withCap = respond(built.s, DONE_LIMIT);
    const without = respond(built.s, undefined);
    for (let i = 0; i < 3; i++) respond(built.s, DONE_LIMIT);
    const times: number[] = [];
    for (let i = 0; i < 50; i++) {
      const t = performance.now();
      respond(built.s, DONE_LIMIT);
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    // The uncapped list is what a board with Done on screen fetches: logged, not asserted.
    const fullTimes: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t = performance.now();
      respond(built.s, undefined);
      fullTimes.push(performance.now() - t);
    }
    fullTimes.sort((a, b) => a - b);
    const full = JSON.parse(without.json).tasks.length;
    const riders = ridersOf(capped.tasks as ListRow[]);
    const bytesOf = (rows: ListRow[]) => rows.reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r)) + 1, 0);
    Object.assign(stats, {
      undeliveredRows: riders.undelivered.length, undeliveredRaw: bytesOf(riders.undelivered),
      parentRows: riders.parents.length, parentRaw: bytesOf(riders.parents),
      historyRows: riders.history.length, historyRaw: bytesOf(riders.history),
      tasks: built.total, buildMs: Math.round(built.buildMs), rows: capped.tasks.length, rowsUncapped: full,
      rawCap: Buffer.byteLength(withCap.json), gzCap: withCap.zipped,
      rawFull: Buffer.byteLength(without.json), gzFull: without.zipped,
      p50: +pct(times, 0.5).toFixed(1), p95: +pct(times, 0.95).toFixed(1),
      fullP50: +pct(fullTimes, 0.5).toFixed(1), fullP95: +pct(fullTimes, 0.95).toFixed(1),
    });
    console.log(
      `board-list size: db=${stats.tasks} tasks built in ${stats.buildMs} ms | capped rows=${stats.rows} raw=${stats.rawCap} gz=${stats.gzCap}` +
      ` | uncapped rows=${stats.rowsUncapped} raw=${stats.rawFull} gz=${stats.gzFull} | server p50=${stats.p50} ms p95=${stats.p95} ms` +
      ` | uncapped p50=${stats.fullP50} ms p95=${stats.fullP95} ms` +
      ` | past the newest: undelivered ${stats.undeliveredRows} rows ${stats.undeliveredRaw} B, open-step parents ${stats.parentRows} rows` +
      ` ${stats.parentRaw} B, estimate history ${stats.historyRows} rows ${stats.historyRaw} B`,
    );
  }, 60_000);

  test("the synthetic database has the size of the real one", () => {
    expect(built.total).toBeGreaterThanOrEqual(9000);
    expect(stats.rowsUncapped).toBeGreaterThan(2000);
    // Building it must stay cheap enough for CI.
    expect(stats.buildMs).toBeLessThan(20_000);
  });

  test("the capped answer fits the byte budget, raw and compressed", () => {
    expect(stats.rawCap).toBeLessThanOrEqual(BYTE_BUDGET_RAW);
    expect(stats.gzCap).toBeLessThanOrEqual(BYTE_BUDGET_GZ);
    // The cap is what buys it: the same list without it is far bigger.
    expect(stats.rawFull).toBeGreaterThan(stats.rawCap * 5);
  });

  test("the capped list keeps every open card, the newest done ones, and past them only what the board reads", () => {
    const rows = capped.tasks as ListRow[];
    // Open roots, plus the open steps whose parent closed (the orphans the board shows).
    const openInDb = (built.db.query(
      `SELECT COUNT(*) AS n FROM tasks t WHERE project_id IN (?, ?) AND status != 'done' AND archived = 0
         AND (parent_task_id IS NULL OR EXISTS (SELECT 1 FROM tasks p WHERE p.id = t.parent_task_id AND p.status = 'done'))`,
    ).get(BIG, CHILD) as { n: number }).n;
    expect(rows.filter((r) => r.status !== "done")).toHaveLength(openInDb);
    const ids = new Set(rows.map((r) => r.id));
    expect(newestDone().filter((id) => !ids.has(id))).toEqual([]);
    const riders = ridersOf(rows);
    expect(riders.other.map((r) => r.id)).toEqual([]);
    for (const project of [BIG, CHILD]) {
      expect(riders.history.filter((r) => r.projectId === project).length).toBeLessThanOrEqual(HISTORY_CAP);
    }
  });

  test("doneTotal is the true number of done roots of the board, merged child included", () => {
    expect(capped.doneTotal).toBe(built.bigDone + built.childDone);
  });

  test("doneLimit=0 sends the open cards only, and still counts the closed ones", () => {
    const open = boardListBody(built.s, query(0)) as { tasks: any[]; doneTotal?: number };
    expect(open.tasks.some((t) => t.status === "done")).toBe(false);
    expect(open.tasks.length).toBe(capped.tasks.filter((t) => t.status !== "done").length);
    expect(open.doneTotal).toBe(capped.doneTotal);
  });

  test("done cards of the merged child count against the cap", () => {
    const rows = capped.tasks as Array<{ projectId?: string; project_id?: string; status: string }>;
    const fromChild = rows.filter((r) => r.status === "done" && (r.projectId ?? r.project_id) === CHILD);
    expect(fromChild.length).toBeGreaterThan(0);
    expect(fromChild.length).toBeLessThan(DONE_LIMIT);
  });

  test("no row carries a field of the project list's omitted list", () => {
    const omitted = new Set<string>(PROJECT_LIST_OMITTED_TASK_FIELDS);
    const leaked = new Set<string>();
    for (const row of capped.tasks) for (const key of Object.keys(row)) if (omitted.has(key)) leaked.add(key);
    expect([...leaked]).toEqual([]);
  });
});

/** The plan SQLite picks for `sql`, one line per step (`detail` of EXPLAIN QUERY PLAN). */
function plan(db: Database, sql: string, params: unknown[]): string[] {
  return (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as any[])) as Array<{ detail: string }>).map((r) => r.detail);
}

/**
 * WHICH INDEX THE LIST READS. Two fixes of this PR are invisible to every other
 * test, rows and bytes included: undo either and the answer stays identical,
 * only slower. The plan is what they changed, so the plan is what is held, on
 * the fixture above (migration indexes, planner stats as production keeps them).
 */
describe("project board list query plans", () => {
  const input: ListTasksInput = {
    scope: "project", projectId: BIG, rootsOnly: true, includeOrphanSubtasks: true,
    includeChildBoards: true, archived: false, doneLimit: DONE_LIMIT, keepReadDone: true,
  };
  const queries = () => createListQueries(built.db, (ids) => JSON.stringify([...new Set(ids)]));
  /** Steps that read the `tasks` table itself (alias `tasks` or `t`), not a parent lookup or json_each. */
  const taskSteps = (steps: string[], alias: string) => steps.filter((d) => new RegExp(`^(SCAN|SEARCH) ${alias}\\b`).test(d));

  test("a board family reaches the project indexes, in the list and in the done count", () => {
    const list = queries().list(input)!;
    const listPlan = plan(built.db, `SELECT * FROM tasks ${list.where} ORDER BY ${list.order}`, list.params);
    // `IN (?, ?)`: with `IN (SELECT value FROM json_each(?))` the planner cannot
    // size the family and scans the whole table (FamilyBinding, list-filter.ts).
    expect(taskSteps(listPlan, "tasks").filter((d) => d.startsWith("SCAN"))).toEqual([]);
    expect(listPlan).toContain("SEARCH tasks USING INDEX idx_tasks_project (project_id=?)");
    const count = queries().countDone(input)!;
    const countPlan = plan(built.db, `SELECT COUNT(*) AS n FROM tasks ${count.where}`, count.params);
    expect(taskSteps(countPlan, "tasks").filter((d) => d.startsWith("SCAN"))).toEqual([]);
    expect(countPlan).toContain("SEARCH tasks USING INDEX idx_tasks_project_status (project_id=? AND status=?)");
  });

  test("the queue rank starts from the todo cards", () => {
    const rankPlan = plan(built.db, RANK_QUEUE_SQL, [UNASSIGNED_PROJECT_ID, iso(0)]);
    // Without the unary `+` the planner walks idx_tasks_parent or idx_tasks_archived,
    // a SEARCH over nearly every task: "no SCAN" alone would not see it.
    expect(taskSteps(rankPlan, "t")).toEqual(["SEARCH t USING INDEX idx_tasks_status (status=?)"]);
  });
});

/** Every statement `fn` runs on `db` through `query`/`prepare`, with the values it was bound to. */
function statementsOf(db: Database, fn: () => void): Array<{ sql: string; params: unknown[] }> {
  const seen: Array<{ sql: string; params: unknown[] }> = [];
  const wrap = (original: (sql: string) => any) => (sql: string) => {
    const st = original(sql);
    return new Proxy(st, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== "function") return v;
        if (prop === "all" || prop === "get" || prop === "values") return (...a: unknown[]) => { seen.push({ sql, params: a }); return v.apply(target, a); };
        return v.bind(target);
      },
    });
  };
  const query = db.query.bind(db);
  const prepare = db.prepare.bind(db);
  (db as any).query = wrap(query);
  (db as any).prepare = wrap(prepare);
  try { fn(); } finally { (db as any).query = query; (db as any).prepare = prepare; }
  return seen;
}

/**
 * THE READS THAT WALKED A WHOLE SET TO KEEP A HANDFUL (2026-12-16, biggest real
 * board: 49 ms on the Mac, of which these five took ~24). Each fix leaves the
 * answer byte for byte the same, so only the plan can tell it is still there.
 */
describe("project board list: card facts read without walking every comment", () => {
  let steps: Array<{ sql: string; params: unknown[] }> = [];
  const OTHER = "other-3";
  beforeAll(() => {
    // A connection nobody has read: the board's statements are kept once compiled (`keptStatement`), and a kept one no
    // longer passes through `query`, where they are caught here.
    const unread = Database.deserialize(built.db.serialize());
    const s = svc(unread);
    steps = statementsOf(unread, () => {
      boardListBody(s, query(DONE_LIMIT));
      boardListBody(s, { ...query(DONE_LIMIT), projectId: OTHER });
    });
  });
  const planOf = (needle: string, nth = 0): string[] => {
    const hits = steps.filter((s) => s.sql.includes(needle));
    expect(hits.length).toBeGreaterThan(nth);
    return plan(built.db, hits[nth]!.sql, hits[nth]!.params);
  };

  test("the slides come off the partial media index, never off every comment", () => {
    const p = planOf("media IS NOT NULL");
    expect(p).toContain("SEARCH task_comments USING COVERING INDEX idx_task_comments_media (task_id=?)");
  });

  test("the last guest writer is found on the author index, not by loading each comment", () => {
    const p = planOf("WITH guest AS MATERIALIZED");
    expect(p).toContain("SEARCH task_comments USING COVERING INDEX idx_task_comments_task_author_kind (task_id=?)");
    expect(p.filter((d) => d.includes("idx_task_comments_task (task_id=?)"))).toEqual([]);
  });

  test("the comments a card draws are picked with one sort of the thread, not four", () => {
    const p = planOf("OVER card_order");
    // One sort for the window, one for the final order: four windows on four partitions made five.
    expect(p.filter((d) => d.startsWith("USE TEMP B-TREE"))).toHaveLength(2);
  });

  test("a board alone takes its newest done cards already sorted, like a family", () => {
    const list = steps.filter((s) => s.sql.startsWith("SELECT id, project_id") && s.params.includes(OTHER));
    expect(list).toHaveLength(1);
    expect(plan(built.db, list[0]!.sql, list[0]!.params)).toContain("SEARCH tasks USING INDEX idx_tasks_done_recency (status=?)");
  });

  test("the estimate history of each board stops at its HISTORY_CAP cards", () => {
    const list = steps.find((s) => s.sql.startsWith("SELECT id, project_id") && s.params.includes(BIG))!;
    const p = plan(built.db, list.sql, list.params);
    // Once per board of the family, in order: no ROW_NUMBER() over all of them.
    expect(p.filter((d) => d === "SEARCH tasks USING INDEX idx_tasks_agent_history (project_id=?)")).toHaveLength(2);
    expect(list.sql).not.toContain("ROW_NUMBER");
  });
});
