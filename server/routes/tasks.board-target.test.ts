/**
 * The board a caller names when it creates or moves a card.
 *
 * A short project name ("alpha" for "alpha-<hash>") used to be stored as is:
 * the answer was ok, and the card lived on a board with no folder, unseen among
 * the others and parked as soon as it was queued.
 *
 * @covers KANBAN-BOARD-TARGET-01
 */
import { test, expect, describe, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { projectIdForPath } from "../../shared/board";
import { freshDb, makeCtx, call } from "./tasks-test-support";

const ALPHA = "/proj/alpha";
const BETA = "/proj/beta";
const TWIN_A = "/proj/twin";
const TWIN_B = "/other/twin";
const REGISTERED = "/elsewhere/gamma";

describe("target board of a create and of a move", () => {
  let db: Database; let router: ReturnType<typeof createTasksRouter>;
  beforeEach(() => {
    db = freshDb();
    db.run("INSERT INTO projects (id, path) VALUES (?, ?)", ["row-gamma", REGISTERED]);
    router = createTasksRouter(makeCtx(db, []), undefined, { listProjectDirs: () => [ALPHA, BETA, TWIN_A, TWIN_B] });
  });

  async function create(board: string) {
    const resp = (await call(router, "POST", `/api/boards/${board}/tasks`, { text: "a card" }))!;
    return { status: resp.status, body: await resp.json() };
  }

  async function move(from: string, taskId: string, toProjectId: string) {
    const resp = (await call(router, "POST", `/api/boards/${from}/tasks/${taskId}/move`, { toProjectId }))!;
    return { status: resp.status, body: await resp.json() };
  }

  const cardCount = () => (db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

  test("a short name that fits one project creates on its real board", async () => {
    for (const [name, path] of [["alpha", ALPHA], ["gamma", REGISTERED]] as const) {
      const made = await create(name);
      expect(made.status).toBe(201);
      expect(made.body.projectId).toBe(projectIdForPath(path));
    }
  });

  test("an unknown name is refused with the boards that exist, and no card is born", async () => {
    const made = await create("nowhere");
    expect(made.status).toBe(400);
    expect(made.body.error).toContain(projectIdForPath(ALPHA));
    expect(made.body.error).toContain(projectIdForPath(BETA));
    expect(cardCount()).toBe(0);
  });

  test("a name shared by two projects is refused listing both", async () => {
    const made = await create("twin");
    expect(made.status).toBe(400);
    expect(made.body.error).toContain(projectIdForPath(TWIN_A));
    expect(made.body.error).toContain(projectIdForPath(TWIN_B));
    expect(cardCount()).toBe(0);
  });

  test("the real id and the special values pass", async () => {
    expect((await create(projectIdForPath(ALPHA))).body.projectId).toBe(projectIdForPath(ALPHA));
    expect((await create("_none")).body.projectId).toBe("_none");
    const auto = await create("_auto");
    expect(auto.status).toBe(201);
    expect(auto.body.projectId).toBe("_none"); // no project named and no workspace
  });

  test("a board without a folder that was configured on purpose still takes cards", async () => {
    db.run("INSERT INTO board_settings (project_id) VALUES ('personal')");
    const made = await create("personal");
    expect(made.status).toBe(201);
    expect(made.body.projectId).toBe("personal");
  });

  test("move resolves a short name, refuses an unknown one and accepts the special values", async () => {
    const card = (await create(projectIdForPath(ALPHA))).body;

    const refused = await move(card.projectId, card.id, "nowhere");
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain(projectIdForPath(BETA));

    const moved = await move(card.projectId, card.id, "beta");
    expect(moved.status).toBe(200);
    expect(moved.body.projectId).toBe(projectIdForPath(BETA));

    const unassigned = await move(moved.body.projectId, card.id, "_none");
    expect(unassigned.body.projectId).toBe("_none");

    const auto = await move("_none", card.id, "_auto");
    expect(auto.status).toBe(200);
    expect(auto.body.projectId).toBe("_none");
  });

  test("a card already stranded on a short name can be moved out with that same name", async () => {
    const card = (await create(projectIdForPath(ALPHA))).body;
    db.run("UPDATE tasks SET project_id = 'alpha' WHERE id = ?", [card.id]);
    const moved = await move("alpha", card.id, "alpha");
    expect(moved.status).toBe(200);
    expect(moved.body.projectId).toBe(projectIdForPath(ALPHA));
  });
});
