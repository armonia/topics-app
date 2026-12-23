/**
 * GET /api/sessions/:key/tasks/:id accepts the 8-character short id agents
 * quote in their threads: the card when that prefix is unique on the board,
 * 409 with the candidates when it is not, 404 below the 8-character floor.
 *
 * @covers KANBAN-SHORT-TASK-ID-01
 */
import { describe, expect, test, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { createTabsRouter } from "./tabs";
import { call, freshDb, makeCtx } from "./tasks-test-support";

describe("get_task takes the short id an agent quotes", () => {
  let db: Database;
  let router: ReturnType<typeof createTasksRouter>;
  beforeEach(() => {
    db = freshDb();
    router = createTasksRouter(makeCtx(db, []));
  });

  const create = async (text: string) => {
    const res = (await call(router, "POST", "/api/sessions/s1/tasks", { text }))!;
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string };
  };
  const read = async (ref: string) => {
    const res = (await call(router, "GET", `/api/sessions/s1/tasks/${ref}`))!;
    return { status: res.status, body: await res.json() };
  };

  test("the 8-character prefix of a unique card returns that card", async () => {
    const card = await create("Short id target");
    const got = await read(card.id.slice(0, 8));
    expect(got.status).toBe(200);
    expect(got.body.task.id).toBe(card.id);
  });

  test("an ambiguous prefix answers 409 and lists every candidate", async () => {
    const a = await create("Refactor the billing export");
    const b = await create("Rename the onboarding wizard");
    const shared = a.id.slice(0, 8);
    // Two real cards on one board whose ids start the same way.
    db.prepare("UPDATE tasks SET id = ? WHERE id = ?").run(`${shared}-0000-4000-8000-000000000000`, b.id);
    const ambiguous = await read(shared);
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.body.code).toBe("ambiguous_task_id");
    const ids = (ambiguous.body.candidates as Array<{ id: string }>).map((c) => c.id).sort();
    expect(ids).toEqual([a.id, `${shared}-0000-4000-8000-000000000000`].sort());
    expect(ambiguous.body.error).toContain(a.id);
    expect(ambiguous.body.error).toContain("Rename the onboarding wizard");

    const tabs = createTabsRouter(makeCtx(db, []), null);
    const tab = (await call(tabs, "GET", `/api/tabs/resolve?ref=/task/${shared}`))!;
    expect(tab.status).toBe(409);
    const conflict = await tab.json() as { code: string; candidates: Array<{ id: string }> };
    expect(conflict.code).toBe("ambiguous_task_id");
    expect(conflict.candidates.map((candidate) => candidate.id).sort()).toEqual(ids);
  });

  test("a prefix shorter than 8 characters is not a short id: 404", async () => {
    const card = await create("Too short to quote");
    expect((await read(card.id.slice(0, 7))).status).toBe(404);
  });

  test("the full id still works", async () => {
    const card = await create("Full id still fine");
    expect((await read(card.id)).body.task.id).toBe(card.id);
  });
});
