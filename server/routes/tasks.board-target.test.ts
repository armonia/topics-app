/**
 * The board named by the caller of the create and move routes: a short project
 * name becomes the real board id, a board that no folder backs is refused.
 * @covers KANBAN-05
 */
import { beforeEach, afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { projectIdForPath } from "../../shared/board";
import type { TasksRouterOpts } from "./tasks-opts";

const root = mkdtempSync(join(tmpdir(), "board-target-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dir = (...parts: string[]) => {
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
};
const topicsApp = dir("topics-app");
const jarvisA = dir("a", "jarvis");
const jarvisB = dir("b", "jarvis");
const home = dir("home");
const REAL = projectIdForPath(topicsApp);

describe("the board a caller names", () => {
  let db: Database;
  let router: ReturnType<typeof createTasksRouter>;
  const build = (opts: Partial<TasksRouterOpts> = {}) =>
    createTasksRouter(makeCtx(db, []), undefined, {
      listProjectDirs: () => [topicsApp, jarvisA, jarvisB],
      ...opts,
    });
  beforeEach(() => { db = freshDb(); router = build(); });

  const post = async (board: string, body: Record<string, unknown> = {}) =>
    (await call(router, "POST", `/api/boards/${board}/tasks`, { text: "card", ...body }))!;
  const move = async (from: string, id: string, to: string) =>
    (await call(router, "POST", `/api/boards/${from}/tasks/${id}/move`, { toProjectId: to }))!;
  const count = () => (db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

  test("POST create: a short name lands on the real board", async () => {
    const res = await post("topics-app");
    expect(res.status).toBe(201);
    expect((await res.json()).projectId).toBe(REAL);
  });

  test("POST create: the full id and the store UUID are accepted", async () => {
    expect((await (await post(REAL)).json()).projectId).toBe(REAL);
    const uuid = "11111111-2222-3333-4444-555555555555";
    db.prepare("INSERT INTO projects (id, name, path) VALUES (?, 'x', ?)").run(uuid, topicsApp);
    expect((await (await post(uuid, { text: "other" })).json()).projectId).toBe(REAL);
  });

  test("POST create: a name that matches nothing is a 400 that lists the boards", async () => {
    const res = await post("nope");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("unknown_board");
    expect(body.boards).toContain(REAL);
    expect(body.error).toContain(REAL);
    expect(count()).toBe(0);
  });

  test("POST create: a name shared by two projects is a 400 that lists both", async () => {
    const res = await post("jarvis");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("ambiguous_board");
    expect([...body.boards].sort()).toEqual([projectIdForPath(jarvisA), projectIdForPath(jarvisB)].sort());
    expect(count()).toBe(0);
  });

  test("POST create: the special boards pass", async () => {
    expect((await (await post("_none")).json()).projectId).toBe("_none");
    const auto = await post("_auto", { text: "fix the topics-app board" });
    expect(auto.status).toBe(201);
    expect((await auto.json()).projectId).toBe(REAL);
  });

  test("POST create: a chat folder the picker hides is still a board by its full id", async () => {
    db.prepare("INSERT INTO topics (id, project_path) VALUES ('t-home', ?)").run(home);
    expect((await post(projectIdForPath(home))).status).toBe(201);
    expect((await post("home", { text: "other" })).status).toBe(400);
  });

  test("POST create: a step under a card of a stray board stays there", async () => {
    const parent = await (await post("_none")).json();
    db.prepare("UPDATE tasks SET project_id = 'stray' WHERE id = ?").run(parent.id);
    const res = await post("stray", { text: "step", parentTaskId: parent.id });
    expect(res.status).toBe(201);
    expect((await res.json()).projectId).toBe("stray");
  });

  test("POST create: the test server's switch lets a made-up board through", async () => {
    router = build({ acceptUnknownBoards: true });
    expect((await (await post("drawer-e2e001")).json()).projectId).toBe("drawer-e2e001");
    expect((await (await post("topics-app", { text: "other" })).json()).projectId).toBe(REAL);
  });

  test("POST move: a short name lands on the real board", async () => {
    const card = await (await post("_none")).json();
    const res = await move("_none", card.id, "topics-app");
    expect(res.status).toBe(200);
    expect((await res.json()).projectId).toBe(REAL);
  });

  test("POST move: unknown and ambiguous targets are refused and the card stays", async () => {
    const card = await (await post("_none")).json();
    for (const target of ["nope", "jarvis"]) {
      expect((await move("_none", card.id, target)).status).toBe(400);
    }
    const row = db.query("SELECT project_id FROM tasks WHERE id = ?").get(card.id) as { project_id: string };
    expect(row.project_id).toBe("_none");
  });

  test("POST move: the special boards pass, and a stray card can leave its board", async () => {
    const card = await (await post("_none")).json();
    db.prepare("UPDATE tasks SET project_id = 'topics-app', text = 'topics-app: fix' WHERE id = ?").run(card.id);
    expect((await (await move("topics-app", card.id, "_auto")).json()).projectId).toBe(REAL);
    expect((await (await move(REAL, card.id, "_none")).json()).projectId).toBe("_none");
  });
});
