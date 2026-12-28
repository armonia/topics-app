/**
 * @covers KANBAN-PLAN-FORECAST-01
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { call, freshDb, makeCtx } from "./tasks-test-support";
import { PLAN_HIERARCHY_DDL } from "../db/test-schema";
import { createPlanRouter } from "./plan";
import { createTasksRouter } from "./tasks";
import { callBigCard } from "../mcp/big-card-tools";
import { projectIdForPath } from "../../shared/board";
import type { RouteHandler } from "../types";

const BOARD = projectIdForPath("/tmp/big-card-project");
let db: Database;
let plan: RouteHandler;
let tasks: RouteHandler;

beforeEach(() => {
  db = freshDb();
  db.run(PLAN_HIERARCHY_DDL);
  const ctx = makeCtx(db, [], { sk1: { projectPath: "/tmp/big-card-project", name: "chat", topicId: "topic1" } });
  plan = createPlanRouter(ctx);
  tasks = createTasksRouter(ctx);
  const at = new Date().toISOString();
  for (const [id, project] of [["aaaaaaaa-1", BOARD], ["bbbbbbbb-2", BOARD], ["cccccccc-3", "elsewhere"]]) {
    db.query(`INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES (?,?,?,'todo',?,?)`).run(id!, project!, `card ${id}`, at, at);
  }
});

/** The MCP tool, over the real tasks router. */
const tool = (args: Parameters<typeof callBigCard>[1]) => callBigCard(
  { sessionKey: "sk1", baseUrl: "http://topics" } as Parameters<typeof callBigCard>[0], args,
  (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    return (await call(tasks, init?.method ?? "GET", `${u.pathname}${u.search}`, body))!;
  }) as unknown as typeof fetch,
);

describe("big cards", () => {
  test("an agent creates, edits, renames and drops a branch; cards stay on the board", async () => {
    expect(await tool({})).toBe("No big card found on this board.");
    const made = await tool({ title: "Search", branches: [{ area: "UI", cards: ["aaaaaaaa"] }, { area: null, cards: ["bbbbbbbb"] }] });
    expect(made).toContain("UI: 0/1 done");
    expect(made).toContain("(no area): 0/1 done");

    // The card moves from the branch with no area to UI.
    const moved = await tool({ title: "search", branches: [{ area: "ui", cards: ["aaaaaaaa", "bbbbbbbb"] }] });
    expect(moved).toContain("UI: 0/2 done");
    expect(moved).not.toContain("(no area)");

    expect(await tool({ title: "Search", new_title: "Find" })).toContain("Big card «Find»");
    await tool({ title: "Find", branches: [{ area: "UI", remove: true }] });
    expect(db.query(`SELECT COUNT(*) AS n FROM tasks`).get()).toEqual({ n: 3 });
    expect(db.query(`SELECT COUNT(*) AS n FROM plan_task_links`).get()).toEqual({ n: 0 });
  });

  test("a card of another board refuses the whole write", async () => {
    await expect(tool({ title: "Search", branches: [{ area: "UI", cards: ["aaaaaaaa", "cccccccc-3"] }] })).rejects.toThrow("not on this board");
    expect(db.query(`SELECT COUNT(*) AS n FROM plan_areas`).get()).toEqual({ n: 0 });
  });

  test("REST: create, read the forecast, refuse what is missing", async () => {
    const put = (await call(plan, "PUT", "/api/plan/big-cards", { projectId: BOARD, title: "Search", branches: [{ area: "API", cards: ["aaaaaaaa-1"] }] }))!;
    expect(put.status).toBe(200);
    const got = (await call(plan, "GET", `/api/plan/forecast?projectId=${BOARD}&title=search`))!;
    expect(await got.json()).toMatchObject({ total: 1, done: 0, eta90: null, firstEta90: null, failed: false });
    expect((await call(plan, "GET", `/api/plan/forecast?projectId=${BOARD}&title=none`))!.status).toBe(404);
    expect((await call(plan, "GET", "/api/plan/forecast"))!.status).toBe(400);
  });

  test("a version of cards with no area takes a date and closes like the others", async () => {
    const put = async (body: Record<string, unknown>) => (await call(plan, "PUT", "/api/plan/big-cards", { projectId: BOARD, ...body }))!;
    const shown = async (body: Record<string, unknown>) => ((await (await put(body)).json()) as { bigCard: Record<string, unknown> | null }).bigCard;
    await put({ title: "Loose", branches: [{ area: null, cards: ["aaaaaaaa-1"] }] });
    expect(await shown({ title: "loose", targetDate: "2026-07-01", closed: true })).toMatchObject({ targetDate: "2026-07-01", closed: true });
    // They follow a new name, and go with the card when it is dropped.
    const renamed = await shown({ title: "Loose", newTitle: "Free", closed: false });
    expect(renamed).toMatchObject({ targetDate: "2026-07-01" });
    expect(renamed).not.toHaveProperty("closed");
    expect((await put({ title: "Free", targetDate: "soon" })).status).toBe(400);
    await put({ title: "Free", closed: true, branches: [{ area: null, remove: true }] });
    expect(db.query(`SELECT (SELECT COUNT(*) FROM plan_closed_versions) + (SELECT COUNT(*) FROM plan_version_dates) AS n`).get()).toEqual({ n: 0 });
  });
});
