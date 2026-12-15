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
import { estimatesByProject, HISTORY_CAP } from "../../shared/task-countdown";
import { boardListBody } from "./board-list";

const PATH = "/w/Shop/landing-app";
const BOARD = boardIdOfRow({ path: PATH });
const LIMIT = 120;
const CLOSED = 200;
const iso = (minutes: number) => new Date(Date.parse("2026-01-01T00:00:00.000Z") + minutes * 60_000).toISOString();

let db: Database;
let s: TaskService;

beforeAll(() => {
  db = freshDb();
  db.run("DROP TABLE projects");
  db.run(`CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, path TEXT NOT NULL,
    color TEXT, icon TEXT, archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  db.run(readFileSync(join(import.meta.dir, "../db/migrations/20261124110000-projects-parent-merge.sql"), "utf8"));
  db.prepare("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('row', 'landing-app', 'landing-app', ?, 't', 't')").run(PATH);
  const insert = db.prepare(`INSERT INTO tasks (id, project_id, text, status, priority, kanban_order, created_at, completed_at, updated_at,
    delivery_commit, landing_state, parent_task_id, agent_ms) VALUES (?, ?, ?, ?, 2, ?, ?, ?, ?, ?, ?, ?, ?)`);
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
