/**
 * A card belongs to the board of the project its title names: the reminder
 * sync and a chat of another project must not leave it on their own board.
 * @covers KANBAN-BOARD-BY-TITLE-01
 */
import { describe, expect, test } from "bun:test";
import { projectIdForPath } from "../services/tasks";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, rawCall, withOwnSessionToken } from "./tasks-test-support";

process.env.JARVIS_CHANNELS_DB = "/nonexistent/channels.sqlite";

const PERSONAL = "/proj/personal";
const OTHER_PATH = "/proj/zenocms";
/** A folder found on disk that nobody registered as a project. */
const LOOSE_FOLDER = "/proj/zenocms/vendor/rust";
/** A registered project, and a loose folder that shares its name. */
const NAMESAKE = "/proj/atlas";
const LOOSE_NAMESAKE = "/elsewhere/atlas";
const ARCHIVED = "/proj/lighthouse";

function setup() {
  const db = freshDb();
  db.run("INSERT INTO topics (id, name, session_key, provider) VALUES ('t1', 'chat', 'sk-t1', 'codex')");
  for (const [id, path] of [["p1", PERSONAL], ["p2", OTHER_PATH]]) {
    db.run("INSERT INTO projects (id, name, path) VALUES (?, ?, ?)", [id!, id!, path!]);
  }
  db.run("INSERT INTO projects (id, name, path) VALUES ('p3', 'atlas', ?)", [NAMESAKE]);
  db.run("INSERT INTO projects (id, name, path, archived) VALUES ('p4', 'lighthouse', ?, 1)", [ARCHIVED]);
  const router = createTasksRouter(makeCtx(db, [], {
    sv: { projectPath: PERSONAL, name: "sv", topicId: "t1" },
  }), undefined, { listProjectDirs: () => [PERSONAL, OTHER_PATH, LOOSE_FOLDER, NAMESAKE, LOOSE_NAMESAKE, ARCHIVED] });
  const post = async (path: string, body: unknown) => {
    const res = (await rawCall(router, "POST", path, body, withOwnSessionToken(path)))!;
    return { status: res.status, body: await res.json() };
  };
  return { post };
}

describe("card board follows the project named in the title", () => {
  test("a reminder from the sync titled «Zeno: …» lands on the Zeno board", async () => {
    const { post } = setup();
    const personal = projectIdForPath(PERSONAL);
    const res = await post(`/api/boards/${personal}/tasks`, { text: "Zeno: standard page", source: "task-sync", kind: "product" });
    expect(res.status).toBe(201);
    expect(res.body.projectId).toBe(projectIdForPath(OTHER_PATH));
  });

  test("a title with no prefix that names one project by its whole name goes to that board", async () => {
    const { post } = setup();
    const res = await post(`/api/boards/${projectIdForPath(PERSONAL)}/tasks`, { text: "Connect Instagram @zenocms to the site", source: "task-sync", kind: "product" });
    expect(res.body.projectId).toBe(projectIdForPath(OTHER_PATH));
  });

  test("a sync reminder that names no project stays on the board it was posted to", async () => {
    const { post } = setup();
    const personal = projectIdForPath(PERSONAL);
    const res = await post(`/api/boards/${personal}/tasks`, { text: "Call the dentist", source: "task-sync", kind: "product" });
    expect(res.body.projectId).toBe(personal);
  });

  test("a root card opened from a chat of another project goes to the project its title names", async () => {
    const { post } = setup();
    const res = await post("/api/sessions/sv/tasks", { text: "Zeno: forms for the Cards section" });
    expect(res.status).toBe(201);
    expect(res.body.projectId).toBe(projectIdForPath(OTHER_PATH));
  });

  test("a folder that is not a registered project never takes a card away, by word or by prefix", async () => {
    const { post } = setup();
    const personal = projectIdForPath(PERSONAL);
    for (const text of ["Rewrite the parser in Rust", "Rust: rewrite the parser"]) {
      const res = await post("/api/sessions/sv/tasks", { text, allow_duplicate: true });
      expect(res.status).toBe(201);
      expect(res.body.projectId).toBe(personal);
    }
  });

  test("a name shared with an unregistered folder is ambiguous: the card stays with the chat", async () => {
    const { post } = setup();
    for (const text of ["Ask Atlas about the button", "Atlas: the button"]) {
      const res = await post("/api/sessions/sv/tasks", { text, allow_duplicate: true });
      expect(res.body.projectId).toBe(projectIdForPath(PERSONAL));
    }
  });

  test("an archived project never takes a card away", async () => {
    const { post } = setup();
    for (const text of ["Repaint the lighthouse", "Lighthouse: repaint"]) {
      const res = await post("/api/sessions/sv/tasks", { text, allow_duplicate: true });
      expect(res.body.projectId).toBe(projectIdForPath(PERSONAL));
    }
  });

  test("a step of a checklist stays on the board of its parent", async () => {
    const { post } = setup();
    const parent = await post("/api/sessions/sv/tasks", { text: "Plain job" });
    const step = await post("/api/sessions/sv/tasks", { text: "Zeno: a step", parent_task_id: parent.body.id });
    expect(step.status).toBe(201);
    expect(step.body.projectId).toBe(projectIdForPath(PERSONAL));
  });
});
