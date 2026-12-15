/**
 * A chat with no project folder works the board of the cards WITHOUT a
 * project, through the real session routes an agent's MCP tools call.
 *
 * @covers KANBAN-143
 */
import { test, expect, describe, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { UNASSIGNED_PROJECT_ID } from "../services/tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

describe("session with no project folder", () => {
  let db: Database; let broadcasts: unknown[]; let router: ReturnType<typeof createTasksRouter>;
  beforeEach(() => {
    db = freshDb(); broadcasts = [];
    router = createTasksRouter(makeCtx(db, broadcasts, {
      sHome: { projectPath: "", name: "home-chat", topicId: "top-home" },
    }));
  });

  test("create_task lands the card on the projectless board instead of refusing", async () => {
    const resp = (await call(router, "POST", "/api/sessions/sHome/tasks", { text: "Rinnovare il passaporto" }))!;
    expect(resp.status).toBe(201);
    const task = await resp.json() as { projectId: string; status: string };
    expect(task.projectId).toBe(UNASSIGNED_PROJECT_ID);
    expect(task.status).toBe("backlog");
  });

  test("list_tasks reads the projectless board, and only it", async () => {
    await call(router, "POST", "/api/sessions/sHome/tasks", { text: "Rinnovare il passaporto" });
    await call(router, "POST", "/api/sessions/s1/tasks", { text: "Build it" });
    const resp = (await call(router, "GET", "/api/sessions/sHome/tasks"))!;
    expect(resp.status).toBe(200);
    const { tasks } = await resp.json() as { tasks: Array<{ text: string; projectId: string }> };
    expect(tasks.map((t) => t.text)).toEqual(["Rinnovare il passaporto"]);
    expect(tasks[0]!.projectId).toBe(UNASSIGNED_PROJECT_ID);
  });

  test("a session key nobody knows is still refused", async () => {
    const resp = (await call(router, "POST", "/api/sessions/nobody/tasks", { text: "x" }))!;
    expect(resp.status).toBe(400);
    expect((await resp.json() as { code: string }).code).toBe("no_project");
  });
});
