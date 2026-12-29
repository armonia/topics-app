/**
 * @covers FEEDCOST-02, FEEDCOST-06
 *
 * The cap itself, on a board whose closed cards are all plain (landed, no
 * agent time, no open step under them): with `?doneLimit=N` the project list
 * carries at most N closed cards, the N most recently closed, and every open
 * card whatever its status. The closed cards that ride past the cap because
 * the board reads them are covered in board-list.unlanded.test.ts.
 */
import { test, expect, describe, beforeAll } from "bun:test";
import { freshDb, svc } from "../services/tasks-test-db";
import type { TaskService } from "../services/tasks-service-types";
import { boardListBody } from "./board-list";

const PROJECT = "plain-board";
const ALL_CLOSED = "all-closed-board";
const CLOSED = 50;
const OPEN_STATUSES = ["backlog", "todo", "in_progress", "review"] as const;
const OPEN_PER_STATUS = 8;
const OPEN = OPEN_STATUSES.length * OPEN_PER_STATUS;
const iso = (minutes: number) => new Date(Date.parse("2026-01-01T00:00:00.000Z") + minutes * 60_000).toISOString();

let s: TaskService;

beforeAll(() => {
  const db = freshDb();
  const insert = db.prepare(`INSERT INTO tasks (id, project_id, text, status, priority, kanban_order, created_at, completed_at, updated_at,
      delivery_commit, landing_state, parent_task_id, agent_ms) VALUES (?, ?, ?, ?, 2, ?, ?, ?, ?, ?, 'landed', NULL, 0)`);
  // Closed cards, `d0` closed first, `d49` last.
  for (let i = 0; i < CLOSED; i++) insert.run(`d${i}`, PROJECT, `done ${i}`, "done", i, iso(i), iso(i), iso(i), "c".repeat(40));
  for (let i = 0; i < 3; i++) insert.run(`e${i}`, ALL_CLOSED, `done ${i}`, "done", i, iso(i), iso(i), iso(i), "c".repeat(40));
  // Open cards older than every closed one, so no recency rule can keep them by accident.
  OPEN_STATUSES.forEach((status, k) => {
    for (let i = 0; i < OPEN_PER_STATUS; i++) {
      const n = k * OPEN_PER_STATUS + i;
      insert.run(`o${n}`, PROJECT, `open ${n}`, status, CLOSED + n, iso(-1000 + n), null, iso(-1000 + n), null);
    }
  });
  s = svc(db);
});

const list = (doneLimit: number | undefined) =>
  boardListBody(s, { projectId: PROJECT, status: undefined, labels: undefined, archived: false, doneLimit }) as {
    tasks: Array<{ id: string; status: string }>;
    doneTotal?: number;
  };

describe("project list with doneLimit=N", () => {
  for (const n of [0, 1, 10, CLOSED - 1, CLOSED, CLOSED + 30]) {
    test(`N=${n}: at most N closed cards, the newest, and every open card`, () => {
      const body = list(n);
      const done = body.tasks.filter((t) => t.status === "done").map((t) => t.id);
      expect(done.length).toBeLessThanOrEqual(n);
      expect(done.length).toBe(Math.min(n, CLOSED));
      const newest = Array.from({ length: Math.min(n, CLOSED) }, (_, i) => `d${CLOSED - 1 - i}`);
      expect([...done].sort()).toEqual([...newest].sort());
      const open = body.tasks.filter((t) => t.status !== "done");
      expect(open).toHaveLength(OPEN);
      for (const status of OPEN_STATUSES) expect(open.filter((t) => t.status === status)).toHaveLength(OPEN_PER_STATUS);
      expect(body.doneTotal).toBe(CLOSED);
    });
  }

  test("without doneLimit the list is whole and carries no doneTotal", () => {
    const body = list(undefined);
    expect(body.tasks.filter((t) => t.status === "done")).toHaveLength(CLOSED);
    expect(body.tasks.filter((t) => t.status !== "done")).toHaveLength(OPEN);
    expect(body.doneTotal).toBeUndefined();
  });

  test("a page of the open cards alone never carries a closed one", () => {
    const page = (projectId: string, status: "review" | undefined, from: number) =>
      boardListBody(s, { projectId, status, labels: undefined, archived: false, doneLimit: 0, from });
    // Open cards on the board: the pages end with them.
    expect(page(PROJECT, undefined, 0)).toMatchObject({ next: null, headEnd: OPEN, doneTotal: CLOSED });
    expect(page(PROJECT, undefined, OPEN)).toMatchObject({ tasks: [], next: null });
    // None at all: an empty list, not the closed ones.
    expect(page(ALL_CLOSED, undefined, 0)).toMatchObject({ tasks: [], next: null, headEnd: 0, doneTotal: 3 });
  });
});
