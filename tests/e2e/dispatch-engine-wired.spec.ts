/**
 * The launch engine answers the task routes on a server that is up. The wiring test of `server-app` asks every port on
 * a test app, where the engine is never switched on and seven `dispatcher_*` ports can only say it is missing: here
 * they are asked for real.
 *
 * @covers KANBAN-79
 */
import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { hermetic } from "./fixtures/hermetic";
import { deleteTask } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";

hermetic(test);

test("on a server that is up, the routes that ask the launch engine are answered by it", async ({ request }) => {
  const temp = `${canonicalTmpRoot()}/e2e-engine-${Date.now()}`;
  const path = `${temp}/motore`;
  mkdirSync(path, { recursive: true });
  const board = boardIdFor(path);
  await ensureBoardProject(request, board);
  const made = await request.post(`/api/boards/${board}/tasks`, { data: { text: "Card per il motore" } });
  expect(made.ok(), await made.text()).toBe(true);
  const { id } = (await made.json()) as { id: string };
  try {
    // 503 «dispatcher_unavailable» with no engine.
    const queue = await request.get("/api/dispatch/memory-queue");
    expect(queue.status(), await queue.text()).toBe(200);
    // Asks `busy_count`, `admission_preview` and `node_status`.
    const capacity = await request.get("/api/system/dispatch-capacity");
    expect(capacity.status(), await capacity.text()).toBe(200);
    // Asks `node_run_doing`, and fails with it.
    const peek = await request.get(`/api/all-boards/tasks/${id}/peek`);
    expect(peek.status(), await peek.text()).toBe(200);
  } finally {
    await deleteTask(request, board, id);
    removeTmpDir(temp);
  }
});
