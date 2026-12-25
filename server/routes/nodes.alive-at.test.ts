/**
 * @covers KANBAN-77
 *
 * The node's `aliveAt` must reach the primary through the real report route: the
 * stall rule on the primary reads it, and a route that drops it would bury a silent build.
 * The card's `requires` travels the same road: without it the primary sends the card back.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectIdForPath } from "../../shared/board-base";
import { newestTopLevelMtime } from "../services/node-run-liveness";
import { createNodesRouter } from "./nodes";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";

const REPO_PATH = "/repo";
const BOARD_ID = projectIdForPath(REPO_PATH);
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function runReport(status: string, requires?: string[]) {
  const worktree = mkdtempSync(join(tmpdir(), "alive-at-"));
  dirs.push(worktree);
  const db = freshDb();
  const ctx = { ...makeCtx(db, []), projectStore: { list: () => [{ id: BOARD_ID, path: REPO_PATH }], get: () => null } } as any;
  const tasksRouter = createTasksRouter(ctx, undefined);
  const nodesRouter = createNodesRouter(ctx, {
    deleteBoardTask: async () => new Response(null, { status: 500 }),
    runGit: async () => ({ code: 1, stdout: "", stderr: "" }),
    worktreeOfTask: () => ({ absPath: worktree, branchName: null, mode: "detached" }),
  });
  const card = await (await call(tasksRouter, "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "run" }))!.json();
  db.prepare("UPDATE tasks SET status = ? WHERE id = ?").run(status, card.id);
  if (requires) db.prepare("UPDATE tasks SET requires = ? WHERE id = ?").run(JSON.stringify(requires), card.id);
  const resp = await call(nodesRouter, "GET", `/api/nodes/runs/${card.id}`);
  expect(resp?.status).toBe(200);
  return { body: await resp!.json(), worktree };
}

describe("GET /api/nodes/runs/:id carries the node's aliveAt", () => {
  test("a live run reports the worktree's last sign of life", async () => {
    const { body, worktree } = await runReport("in_progress");
    expect(typeof body.aliveAt).toBe("number");
    expect(body.aliveAt).toBeGreaterThanOrEqual(newestTopLevelMtime(worktree)!);
  });

  test("a run out of in_progress reports none", async () => {
    const { body } = await runReport("review");
    expect(body.aliveAt).toBeNull();
  });
});

describe("GET /api/nodes/runs/:id carries the card's requires", () => {
  test("what the node's agent declared reaches the primary", async () => {
    const { body } = await runReport("todo", ["os:macos"]);
    expect(body.requires).toEqual(["os:macos"]);
  });
});

/** @covers SUBAGENT-39 */
describe("GET /api/nodes/runs/:id books the turn in flight before answering", () => {
  test("what the open turn used is in the report's usage", async () => {
    const db = freshDb();
    const ctx = { ...makeCtx(db, []), projectStore: { list: () => [{ id: BOARD_ID, path: REPO_PATH }], get: () => null } } as any;
    const nodesRouter = createNodesRouter(ctx, {
      deleteBoardTask: async () => new Response(null, { status: 500 }),
      runGit: async () => ({ code: 1, stdout: "", stderr: "" }),
      // Stands in for the dispatcher: the card's floor rises when the route asks.
      bookLiveUsage: (id) => { db.prepare("UPDATE tasks SET agent_tokens = 700, agent_cost_cents = 12 WHERE id = ?").run(id); },
    });
    const card = await (await call(createTasksRouter(ctx, undefined), "POST", `/api/boards/${BOARD_ID}/tasks`, { text: "run" }))!.json();
    const body = await (await call(nodesRouter, "GET", `/api/nodes/runs/${card.id}`))!.json();
    expect(body.usage).toMatchObject({ tokens: 700, costCents: 12 });
  });
});
