/**
 * GET /api/sessions/:key/tasks/:id for a card that lives on another project's
 * board: it still answers 404, but names the project and the status instead of
 * "task not found", so nobody reads a closed card as a vanished one.
 *
 * @covers KANBAN-OTHER-BOARD-CARD-01
 */
import { describe, expect, test, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { projectIdForPath } from "../services/tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";

describe("get_task on a card of another board", () => {
  let db: Database;
  let router: ReturnType<typeof createTasksRouter>;
  let card: string;
  const otherPath = "/work/other-app";

  beforeEach(async () => {
    db = freshDb();
    router = createTasksRouter(makeCtx(db, []));
    db.run("INSERT INTO projects (id, name, path) VALUES ('p-other', 'Other App', ?)", [otherPath]);
    const res = (await call(router, "POST", "/api/sessions/s1/tasks", { text: "Closed elsewhere" }))!;
    card = ((await res.json()) as { id: string }).id;
    db.run("UPDATE tasks SET project_id = ?, status = 'done' WHERE id = ?", [projectIdForPath(otherPath), card]);
  });

  const read = async (ref: string) => {
    const res = (await call(router, "GET", `/api/sessions/s1/tasks/${ref}`))!;
    return { status: res.status, body: (await res.json()) as { error: string; code: string; task?: unknown } };
  };

  for (const [label, ref] of [["full id", () => card], ["short id", () => card.slice(0, 8)]] as const) {
    test(`the ${label} names the project and the status, without the card`, async () => {
      const got = await read(ref());
      expect(got.status).toBe(404);
      expect(got.body.code).toBe("other_project");
      expect(got.body.error).not.toContain("task not found");
      expect(got.body.error).toContain(card);
      expect(got.body.error).toContain("«Other App»");
      expect(got.body.error).toContain("status done");
      expect(got.body.task).toBeUndefined();
    });
  }

  test("an archived card says so", async () => {
    db.run("UPDATE tasks SET archived = 1 WHERE id = ?", [card]);
    expect((await read(card)).body.error).toContain("archived");
  });

  test("an unregistered folder is named by its board id without the hash", async () => {
    db.run("DELETE FROM projects");
    expect((await read(card)).body.error).toContain("«other-app»");
  });

  test("a short id shared by several cards elsewhere lists them", async () => {
    const twin = `${card.slice(0, 8)}-0000-4000-8000-000000000000`;
    const res = (await call(router, "POST", "/api/sessions/s1/tasks", { text: "Second one elsewhere" }))!;
    const second = ((await res.json()) as { id: string }).id;
    db.run("UPDATE tasks SET id = ?, project_id = ? WHERE id = ?", [twin, projectIdForPath(otherPath), second]);
    const got = await read(card.slice(0, 8));
    expect(got.status).toBe(409);
    expect(got.body.code).toBe("ambiguous_task_id");
    expect(got.body.error).toContain(twin);
  });

  test("another board's card stays read-only", async () => {
    const res = (await call(router, "PATCH", `/api/sessions/s1/tasks/${card}`, { status: "todo" }))!;
    expect(res.ok).toBe(false);
    expect(db.query("SELECT status FROM tasks WHERE id = ?").get(card)).toEqual({ status: "done" });
  });

  test("an id that exists nowhere is still «task not found»", async () => {
    const got = await read("00000000-0000-4000-8000-000000000000");
    expect(got.status).toBe(404);
    expect(got.body).toEqual({ error: "task not found", code: "not_found" });
  });
});
