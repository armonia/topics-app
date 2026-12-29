/**
 * THE CEILING OF THE LIST ROUTES (FEEDCOST-06): with a lot of data behind them,
 * no answer the product asks for weighs more than `LIST_BODY_CAP_BYTES`, and
 * following `next` gives back every row the unpaged answer holds.
 *
 * Each case also proves its data is big enough: unpaged, the same route is over
 * the ceiling. Red on a route that grows past it, or that stops paging.
 *
 * @covers FEEDCOST-06, FEEDCOST-09
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { createScheduledJobsRouter } from "./scheduled-jobs";
import { createJobsService } from "../schedule/jobs-service";
import { migratedDb } from "../schedule/command-test-support";
import { freshDb, makeCtx, rawCall } from "./tasks-test-support";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { LIST_BODY_CAP_BYTES } from "../../shared/list-page";
import type { RouteHandler } from "../types";

const CARDS_OPEN = 400;
const CARDS_DONE = 900;
const long = (chars: number) => "review the delivery of the card. ".repeat(Math.ceil(chars / 33)).slice(0, chars);
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

/** Follows `next` to the end; every body is measured. */
async function readPages(router: RouteHandler, path: string, key: "tasks" | "jobs") {
  const rows: Array<{ id: string }> = [];
  const sizes: number[] = [];
  let from: number | null = 0;
  let headEnd: number | undefined;
  while (from !== null) {
    const res: Response = (await rawCall(router, "GET", `${path}${path.includes("?") ? "&" : "?"}from=${from}`))!;
    expect(res.status).toBe(200);
    const text = await res.text();
    sizes.push(Buffer.byteLength(text));
    const body = JSON.parse(text) as Record<string, any>;
    rows.push(...body[key]);
    headEnd ??= body.headEnd;
    expect(body.next === null || body.next > from).toBe(true);
    from = body.next;
  }
  return { rows, sizes, headEnd };
}

const whole = async (router: RouteHandler, path: string, key: "tasks" | "jobs" | "messages") => {
  const text = await (await rawCall(router, "GET", path))!.text();
  return { bytes: Buffer.byteLength(text), rows: JSON.parse(text)[key] as Array<{ id: string }> };
};

const ids = (rows: Array<{ id: string }>) => [...new Set(rows.map((r) => r.id))].sort();

describe("the board lists stay under the ceiling", () => {
  let router: RouteHandler;
  beforeAll(() => {
    const db = freshDb();
    const card = db.prepare("INSERT INTO tasks (id, project_id, text, description, status, priority, kanban_order, created_at, completed_at, updated_at) VALUES (?, 'shop', ?, ?, ?, 2, ?, ?, ?, ?)");
    const comment = db.prepare("INSERT INTO task_comments (id, task_id, author, content, created_at) VALUES (?, ?, 'agent', ?, ?)");
    db.run("BEGIN");
    for (let i = 0; i < CARDS_OPEN + CARDS_DONE; i++) {
      const done = i >= CARDS_OPEN;
      card.run(`c${i}`, long(160), long(3000), done ? "done" : (["backlog", "todo", "review"] as const)[i % 3]!, i, at(i), done ? at(i) : null, at(i));
      comment.run(`m${i}`, `c${i}`, long(900), at(i));
    }
    db.run("COMMIT");
    router = createTasksRouter(makeCtx(db, []));
  });

  for (const [name, path] of [
    ["the project board", "/api/boards/shop/tasks?doneLimit=120"],
    ["the project board asked for every card", "/api/boards/shop/tasks"],
    ["the feed of every board", "/api/all-boards/tasks"],
  ] as const) {
    test(name, async () => {
      const full = await whole(router, path, "tasks");
      expect(full.bytes).toBeGreaterThan(LIST_BODY_CAP_BYTES);
      const paged = await readPages(router, path, "tasks");
      expect(Math.max(...paged.sizes)).toBeLessThanOrEqual(LIST_BODY_CAP_BYTES);
      for (const id of ids(full.rows)) expect(ids(paged.rows)).toContain(id);
    });
  }

  test("past the capped head come the older closed cards, newest first, each once", async () => {
    const paged = await readPages(router, "/api/boards/shop/tasks?doneLimit=120", "tasks");
    expect(paged.rows).toHaveLength(CARDS_OPEN + CARDS_DONE);
    expect(ids(paged.rows)).toHaveLength(CARDS_OPEN + CARDS_DONE);
    const older = paged.rows.slice(paged.headEnd!);
    expect(older.length).toBeGreaterThan(0);
    expect(older.map((r) => r.id)).toEqual(Array.from({ length: older.length }, (_, i) => `c${CARDS_OPEN + CARDS_DONE - 121 - i}`));
  });
});

describe("the scheduled jobs stay under the ceiling", () => {
  test("every job comes, a page at a time", async () => {
    const db = migratedDb();
    const jobs = createJobsService(db, {
      engine: {} as never, now: () => new Date("2026-01-01T00:00:00.000Z"), projectPath: () => null,
      knownChoices: { agents: () => [] },
    });
    for (let i = 0; i < 400; i++) {
      jobs.create({
        name: `job ${i}`, schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        action: { kind: "command", argv: ["echo", long(900)], cwd: "/work/dir" }, enabled: false,
      }, { signed: true });
    }
    const ctx = { json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }) } as never;
    const router = createScheduledJobsRouter(ctx, jobs, { pauseStarts() {}, resumeStarts() {}, isPaused: () => false, inFlight: () => 0 }, async () => []);
    const full = await whole(router, "/api/scheduled-jobs", "jobs");
    expect(full.bytes).toBeGreaterThan(LIST_BODY_CAP_BYTES);
    const paged = await readPages(router, "/api/scheduled-jobs", "jobs");
    expect(Math.max(...paged.sizes)).toBeLessThanOrEqual(LIST_BODY_CAP_BYTES);
    expect(ids(paged.rows)).toEqual(ids(full.rows));
  });
});

describe("a chat's messages stay under the ceiling", () => {
  const ROOT = testTmpDir("list-size-messages");
  beforeAll(() => setupTestDataDir(join(ROOT, "data")));
  afterAll(() => cleanupTestDataDir(ROOT));

  test("`fit=1` keeps the newest that fit", async () => {
    const { createTopicsRouter } = await import("./topics");
    const ctx = await createTestAppContext();
    const router = createTopicsRouter(ctx);
    const now = at(0);
    ctx.saveSingleTopic({ id: "big", name: "big", slug: "big", parentId: null, sessionKey: "topic:big", color: "blue", icon: "chat", createdAt: now, updatedAt: now, archived: false } as never);
    ctx.saveLocalMessages("topic:big", Array.from({ length: 200 }, (_, i) => ({
      id: `m${i}`, role: i % 2 ? "assistant" : "user", content: long(4000), timestamp: at(i), parentId: i ? `m${i - 1}` : null,
    })) as never);
    const full = await whole(router, "/api/topics/big/messages?limit=200", "messages");
    expect(full.bytes).toBeGreaterThan(LIST_BODY_CAP_BYTES);
    const fitted = await whole(router, "/api/topics/big/messages?limit=200&fit=1", "messages");
    expect(fitted.bytes).toBeLessThanOrEqual(LIST_BODY_CAP_BYTES);
    expect(fitted.rows.length).toBeGreaterThan(20);
    expect(fitted.rows.map((r) => r.id)).toEqual(full.rows.slice(-fitted.rows.length).map((r) => r.id));
  });

  test("the channel bridge asks that way only where it does not look for a message (FEEDCOST-09)", () => {
    const fitted = ["engine.rs", "launch.rs"].flatMap((file) => {
      let name = "";
      return readFileSync(join(import.meta.dir, "../../services/channels/src", file), "utf8").split("\n").flatMap((line) => {
        name = /^\s*(?:pub )?fn (\w+)/.exec(line)?.[1] ?? name;
        return line.includes("/messages?limit=") && line.includes("&fit=1") ? [name] : [];
      });
    });
    expect(fitted).toEqual(["drop_refused_chat", "replacement", "agent_last_activity"]);
  });
});
