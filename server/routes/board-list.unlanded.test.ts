/**
 * @covers FEEDCOST-02
 *
 * The closed cards the board reads with Done hidden, past the N most recent.
 * With Done hidden the list carries only the most recent closed cards, and
 * three things on screen still read older ones; each must see what it saw with
 * every closed card loaded, as on main:
 *  - the Delivery control (`DeliveryControl`, `showsLandingDebt`): closed cards
 *    whose delivery never reached main;
 *  - an open step's card, which names its closed parent (`useCardRenderer`);
 *  - the countdown of a working card, estimated from its project's last closed
 *    cards with agent time (`estimatesByProject`).
 */
import { test, expect, describe, beforeAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { freshDb, svc } from "../services/tasks-test-db";
import type { TaskService } from "../services/tasks-service-types";
import { boardIdOfRow } from "../../shared/project-family";
import { showsLandingDebt } from "../../shared/board-questions";
import { estimateBasis, HISTORY_CAP, MIN_ESTIMATE_SAMPLES, type EstimateBasis } from "../../shared/task-countdown";
import { boardListBody } from "./board-list";

/** What a page opened before the estimate travelled on the card does with the list: one estimate per project, from its closed cards. */
function estimatesByProject(tasks: Iterable<{ status: string; projectId: string; agentMs: number; completedAt?: string | null }>): Map<string, EstimateBasis> {
  const byProject = new Map<string, Array<{ agentMs: number; at: number }>>();
  for (const t of tasks) {
    if (t.status !== "done" || !(t.agentMs > 0)) continue;
    const xs = byProject.get(t.projectId) ?? [];
    xs.push({ agentMs: t.agentMs, at: t.completedAt ? Date.parse(t.completedAt) || 0 : 0 });
    byProject.set(t.projectId, xs);
  }
  const out = new Map<string, EstimateBasis>();
  for (const [id, xs] of byProject) {
    const e = estimateBasis(xs.sort((a, b) => b.at - a.at));
    if (e) out.set(id, e);
  }
  return out;
}

const PATH = "/w/Shop/landing-app";
const BOARD = boardIdOfRow({ path: PATH });
const LIMIT = 120;
const CLOSED = 200;
const iso = (minutes: number) => new Date(Date.parse("2026-01-01T00:00:00.000Z") + minutes * 60_000).toISOString();

let db: Database;
let s: TaskService;

/** A task database whose `projects` table carries the board family columns. */
function projectsDb(): Database {
  const out = freshDb();
  out.run("DROP TABLE projects");
  out.run(`CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, path TEXT NOT NULL,
    color TEXT, icon TEXT, archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  out.run(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261124110000-projects-parent-merge.sql"), "utf8"));
  return out;
}

const INSERT_TASK = `INSERT INTO tasks (id, project_id, text, status, priority, kanban_order, created_at, completed_at, updated_at,
    delivery_commit, landing_state, parent_task_id, agent_ms) VALUES (?, ?, ?, ?, 2, ?, ?, ?, ?, ?, ?, ?, ?)`;

beforeAll(() => {
  db = projectsDb();
  db.prepare("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('row', 'landing-app', 'landing-app', ?, 't', 't')").run(PATH);
  const insert = db.prepare(INSERT_TASK);
  // Closed cards, `c0` the oldest. The four oldest carry the landing states under test.
  const landing: Record<number, [string | null, string | null]> = {
    0: ["a".repeat(40), "unlanded"], // debt: rides
    1: ["b".repeat(40), "landed"], // landed: stays out
    2: [null, "unlanded"], // no delivery snapshot: the client shows no debt, stays out
    3: ["", "unlanded"], // empty snapshot: `!!''` is false on the client, stays out
  };
  // `c4` is the closed parent of an open step; `c10`..`c69` carry agent time, so the estimate
  // reads the last HISTORY_CAP of them (`c20`..`c69`), all older than the N most recent.
  for (let i = 0; i < CLOSED; i++) {
    const [commit, state] = landing[i] ?? ["c".repeat(40), "landed"];
    const agentMs = i >= 10 && i < 70 ? 60_000 * (i + 1) : 0;
    insert.run(`c${i}`, BOARD, `closed ${i}`, "done", i, iso(i), iso(i), iso(i), commit, state, null, agentMs);
  }
  insert.run("open", BOARD, "open", "todo", CLOSED, iso(CLOSED), null, iso(CLOSED), null, null, null, 0);
  insert.run("step", BOARD, "step", "todo", CLOSED + 1, iso(CLOSED), null, iso(CLOSED), null, null, "c4", 0);
  s = svc(db);
});

const body = (doneLimit: number | undefined) =>
  boardListBody(s, { projectId: BOARD, status: undefined, labels: undefined, archived: false, doneLimit }) as {
    tasks: Array<{ id: string; status: string; projectId: string; agentMs: number; completedAt?: string | null; parentTaskId?: string | null; landingState: string | null; deliveryCommit: string | null }>;
    doneTotal?: number;
  };

describe("the capped board list keeps the closed cards the board reads with Done hidden", () => {
  test("an old unlanded card rides the cap, an old landed one does not", () => {
    const ids = new Set(body(LIMIT).tasks.map((t) => t.id));
    expect(ids.has("c0")).toBe(true);
    expect(ids.has("c1")).toBe(false);
    expect(ids.has("c2")).toBe(false);
    expect(ids.has("c3")).toBe(false);
    expect(ids.has("open")).toBe(true);
  });

  test("the Delivery control sees on the capped list exactly what it sees on the full one", () => {
    const debt = (rows: ReturnType<typeof body>["tasks"]) => rows.filter(showsLandingDebt).map((t) => t.id).sort();
    expect(debt(body(LIMIT).tasks)).toEqual(debt(body(undefined).tasks));
    expect(debt(body(LIMIT).tasks)).toEqual(["c0"]);
  });

  test("an old closed parent of an open step rides the cap, so the step's card still names it", () => {
    const ids = new Set(body(LIMIT).tasks.map((t) => t.id));
    expect(ids.has("step")).toBe(true);
    expect(ids.has("c4")).toBe(true);
    expect(ids.has("c5")).toBe(false);
  });

  test("the countdown estimate reads on the capped list the same closed cards as on the full one", () => {
    const done = (rows: ReturnType<typeof body>["tasks"]) => rows.filter((t) => t.status === "done");
    expect(estimatesByProject(done(body(LIMIT).tasks))).toEqual(estimatesByProject(done(body(undefined).tasks)));
    const ids = new Set(body(LIMIT).tasks.map((t) => t.id));
    expect(ids.has(`c${70 - HISTORY_CAP}`)).toBe(true);
    expect(ids.has(`c${69 - HISTORY_CAP}`)).toBe(false);
  });

  test("nothing else rides, and doneTotal still counts every closed card", () => {
    const capped = body(LIMIT);
    // The N most recent, the unlanded one, the step's parent, the HISTORY_CAP with agent time.
    expect(capped.tasks.filter((t) => t.status === "done")).toHaveLength(LIMIT + 1 + 1 + HISTORY_CAP);
    expect(capped.doneTotal).toBe(CLOSED);
  });
});

/**
 * The estimate history is per PROJECT, and a merged board is several projects:
 * `estimatesByProject` groups the closed cards by `projectId`, so each project of
 * the family needs its own last HISTORY_CAP. One window over the whole family
 * would hand them all to the busiest project and leave the quiet one estimating
 * from nothing.
 */
describe("the estimate history of a merged board is kept per project", () => {
  const PARENT_PATH = "/w/Shop/family-app";
  const CHILD_PATH = "/w/Shop/family-app-modules";
  const PARENT = boardIdOfRow({ path: PARENT_PATH });
  const CHILD = boardIdOfRow({ path: CHILD_PATH });
  const PARENT_TIMED = HISTORY_CAP + 15;
  const CHILD_TIMED = MIN_ESTIMATE_SAMPLES + 2;
  let family: TaskService;

  beforeAll(() => {
    const familyDb = projectsDb();
    const addProject = familyDb.prepare("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES (?, ?, ?, ?, 't', 't')");
    addProject.run("row-parent", "family-app", "family-app", PARENT_PATH);
    addProject.run("row-child", "family-app-modules", "family-app-modules", CHILD_PATH);
    familyDb.run("UPDATE projects SET parent_id = 'row-parent', merge_mode = 'accorpa' WHERE id = 'row-child'");
    const insert = familyDb.prepare(INSERT_TASK);
    let order = 0;
    const close = (id: string, board: string, minute: number, agentMs: number) =>
      insert.run(id, board, id, "done", order++, iso(minute), iso(minute), iso(minute), "c".repeat(40), "landed", null, agentMs);
    // The child's few timed cards are the oldest of the family; the parent's come
    // next, and LIMIT cards without agent time are the most recent of all.
    for (let i = 0; i < CHILD_TIMED; i++) close(`b${i}`, CHILD, i, 30_000 * (i + 1));
    for (let i = 0; i < PARENT_TIMED; i++) close(`a${i}`, PARENT, 100 + i, 60_000 * (i + 1));
    for (let i = 0; i < LIMIT; i++) close(`r${i}`, PARENT, 1_000 + i, 0);
    family = svc(familyDb);
  });

  const list = (doneLimit: number | undefined) =>
    boardListBody(family, { projectId: PARENT, status: undefined, labels: undefined, archived: false, doneLimit }) as {
      tasks: Array<{ id: string; status: string; projectId: string; agentMs: number; completedAt?: string | null }>;
    };

  test("the quiet project keeps its timed cards next to the busy project's last HISTORY_CAP", () => {
    const ids = new Set(list(LIMIT).tasks.map((t) => t.id));
    const childKept = Array.from({ length: CHILD_TIMED }, (_, i) => `b${i}`).filter((id) => ids.has(id));
    expect(childKept).toHaveLength(CHILD_TIMED);
    const parentKept = Array.from({ length: PARENT_TIMED }, (_, i) => `a${i}`).filter((id) => ids.has(id));
    // The newest HISTORY_CAP of the parent, and not one older.
    expect(parentKept).toEqual(Array.from({ length: HISTORY_CAP }, (_, i) => `a${PARENT_TIMED - HISTORY_CAP + i}`));
  });

  test("both projects estimate on the capped list as on the full one", () => {
    const done = (rows: ReturnType<typeof list>["tasks"]) => rows.filter((t) => t.status === "done");
    const capped = estimatesByProject(done(list(LIMIT).tasks));
    expect(capped).toEqual(estimatesByProject(done(list(undefined).tasks)));
    expect(capped.has(CHILD)).toBe(true);
  });
});
