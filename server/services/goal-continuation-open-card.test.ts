/**
 * A chat waiting on a card it opened is not asked «objective still open», even
 * when the server has no memory of the card (restart): the board row says it.
 *
 * Nothing about the card is written by hand: the schema is the real migrations,
 * the chat opens the card through its own route, and the board and the
 * dispatcher functions move it, so the columns read here are the ones written.
 *
 * @covers SUBAGENT-12
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { createGoalContinuation, type TurnEndInfo } from "./goal-continuation";
import { setGoal } from "./goals";
import { createTaskService, projectIdForPath, type TaskService } from "./tasks";
import { createTasksRouter } from "../routes/tasks";
import { call, makeCtx } from "../routes/tasks-test-support";
import { runMigrations } from "../../scripts/lib/db/db";
import { _resetCardOutcomeRegistry } from "../lib/card-outcome-registry";

const ROOT = join(import.meta.dir, "..", "..");
const BOARD = projectIdForPath("/proj/one");
const CHAT = "top-s1";
const OTHER_CHAT = "top-s2";

let db: Database;
let svc: TaskService;
let router: ReturnType<typeof createTasksRouter>;
let judged: number;
let nudges: string[];
let timers: Array<() => void>;
let migrated: Uint8Array | undefined;

/** The production schema, built once and copied for every case. */
function productionDb(): Database {
  if (!migrated) {
    const base = new Database(":memory:");
    runMigrations(base, ROOT);
    migrated = base.serialize();
    base.close();
  }
  const copy = Database.deserialize(migrated);
  copy.run("PRAGMA foreign_keys = ON");
  return copy;
}

function loop() {
  return createGoalContinuation({
    db,
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
    judge: async () => { judged++; return "continue"; },
    resend: async ({ text }) => { nudges.push(text); },
    announce: () => {},
    broadcast: () => {},
  });
}

const turn: TurnEndInfo = {
  sessionKey: `topic:${CHAT}`, topicId: CHAT, dispatched: false, end: "end_turn",
  discarded: false, pendingAsk: false, usedTools: true, lastAssistantText: "waiting for the card",
};

/** The chat opens a card with its own `create_task` route. It is born in backlog. */
async function openCard(session = "s1"): Promise<string> {
  const res = (await call(router, "POST", `/api/sessions/${session}/tasks`, { text: `a job for ${session}` }))!;
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

/** A person drags the card to another column of the board. */
async function move(id: string, status: string): Promise<void> {
  const res = (await call(router, "PATCH", `/api/boards/${BOARD}/tasks/${id}`, { status }, { "X-Topics-Action-Origin": "interface" }))!;
  expect(res.status).toBe(200);
}

/** The dispatcher starts the card in a chat, as `task-dispatcher-launch` does. */
async function dispatch(id: string, topicId = "top-worker"): Promise<void> {
  await move(id, "todo");
  expect(svc.claim({ taskId: id, cap: 5, maxAttempts: 3 })).not.toBeNull();
  svc.bindTopic({ taskId: id, topicId, freshSession: true, ownChat: topicId !== CHAT });
  svc.setDispatchState({ taskId: id, state: "working" });
}

beforeEach(() => {
  _resetCardOutcomeRegistry();
  db = productionDb();
  for (const [id, key] of [[CHAT, "s1"], [OTHER_CHAT, "s3"], ["top-worker", "worker"]]) {
    db.run(
      "INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES (?, ?, ?, ?, '/proj/one', 'x', 'x')",
      [id!, id!, id!, key!],
    );
  }
  svc = createTaskService(db);
  router = createTasksRouter(
    makeCtx(db, [], { s3: { projectPath: "/proj/one", name: "other-chat", topicId: OTHER_CHAT } }),
    undefined,
    { listProjectDirs: () => ["/proj/one"] },
  );
  setGoal(db, { topicId: CHAT, content: "finish the thing" });
  judged = 0;
  nudges = [];
  timers = [];
});

afterEach(() => db.close());

/** The server restarted: whatever it remembered of the cards is gone. */
async function endTurnAfterRestart(): Promise<string> {
  _resetCardOutcomeRegistry();
  return loop()(turn);
}

async function expectWaiting(): Promise<void> {
  expect(await endTurnAfterRestart()).toBe("background");
  expect(judged).toBe(0);
  expect(nudges).toHaveLength(0);
  expect(timers).toHaveLength(1);
}

async function expectNudged(): Promise<void> {
  expect(await endTurnAfterRestart()).toBe("continued");
  expect(nudges).toHaveLength(1);
}

describe("goal nudge vs a card the chat opened", () => {
  test("a card in todo: no judge, no nudge, a check-in is armed", async () => {
    await move(await openCard(), "todo");
    await expectWaiting();
  });

  test("a card the dispatcher is working: no judge, no nudge", async () => {
    const id = await openCard();
    await dispatch(id);
    expect(db.query("SELECT status, origin_topic_id, assigned_topic_id, dispatch_state FROM tasks WHERE id = ?").get(id))
      .toEqual({ status: "in_progress", origin_topic_id: CHAT, assigned_topic_id: "top-worker", dispatch_state: "working" });
    await expectWaiting();
  });

  test("the opener falls back to created_by_topic_id, as the outcome wake does", async () => {
    svc.create({ projectId: BOARD, text: "no origin chat", status: "todo", createdByTopicId: CHAT });
    await expectWaiting();
  });

  test("a card still in backlog owes nothing", async () => {
    await openCard();
    await expectNudged();
  });

  test.each(["review", "done"])("a card moved to %s owes nothing", async (status) => {
    const id = await openCard();
    await dispatch(id);
    await move(id, status);
    await expectNudged();
  });

  test("a card parked as failed in the queue column owes nothing", async () => {
    const id = await openCard();
    await dispatch(id);
    svc.release({ taskId: id, requeue: false, keepInTodo: true, parkState: "failed" });
    expect(db.query("SELECT status, dispatch_state FROM tasks WHERE id = ?").get(id))
      .toEqual({ status: "todo", dispatch_state: "failed" });
    await expectNudged();
  });

  test("an archived card owes nothing", async () => {
    const id = await openCard();
    await move(id, "todo");
    svc.archive({ taskId: id });
    await expectNudged();
  });

  test("a card of another chat owes nothing", async () => {
    await move(await openCard("s3"), "todo");
    await expectNudged();
  });

  test("a card the chat works itself owes nothing", async () => {
    await dispatch(await openCard(), CHAT);
    await expectNudged();
  });

  test("the check-in tells the model the work still runs", async () => {
    await dispatch(await openCard());
    await endTurnAfterRestart();
    await timers[0]!();
    await Bun.sleep(5);
    expect(nudges[0]).toContain("still running");
  });

  test("a board that cannot be read is logged, and the chat is nudged", async () => {
    db.run("ALTER TABLE tasks RENAME COLUMN dispatch_state TO renamed_away");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expectNudged();
      expect(warn.mock.calls.flat().join(" ")).toContain("dispatch_state");
    } finally {
      warn.mockRestore();
    }
  });
});
