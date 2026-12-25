/**
 * A chat waiting on a card it opened is not asked «objective still open», even
 * when the server has no memory of the card (restart): the board row says it.
 *
 * @covers SUBAGENT-12
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { createGoalContinuation, type TurnEndInfo } from "./goal-continuation";
import { setGoal } from "./goals";
import { PAUSED_PROJECT_ID, PAUSED_TOPIC_ID, pausedProjectDb } from "../../tests/helpers/paused-project";
import { _resetCardOutcomeRegistry } from "../lib/card-outcome-registry";

const MIG = join(import.meta.dir, "..", "db", "migrations");

let db: Database;
let judged: number;
let nudges: string[];
let timers: Array<() => void>;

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
  sessionKey: `topic:${PAUSED_TOPIC_ID}`, topicId: PAUSED_TOPIC_ID, dispatched: false, end: "end_turn",
  discarded: false, pendingAsk: false, usedTools: true, lastAssistantText: "waiting for the card",
};

function card(o: { status: string; origin?: string | null; createdBy?: string | null; assigned?: string; dispatch?: string; archived?: number }): void {
  db.run(
    `INSERT INTO tasks (id, project_id, text, status, origin_topic_id, created_by_topic_id, assigned_topic_id, dispatch_state, archived, created_at, updated_at)
     VALUES (?, ?, 'a card', ?, ?, ?, ?, ?, ?, 'x', 'x')`,
    [crypto.randomUUID(), PAUSED_PROJECT_ID, o.status, o.origin === undefined ? PAUSED_TOPIC_ID : o.origin,
      o.createdBy ?? null, o.assigned ?? null, o.dispatch ?? null, o.archived ?? 0],
  );
}

beforeEach(() => {
  _resetCardOutcomeRegistry();
  db = pausedProjectDb();
  for (const f of ["064-topic-goals.sql", "20260903232650-goal-continuazione.sql"]) db.run(readFileSync(join(MIG, f), "utf-8"));
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, text TEXT, status TEXT, origin_topic_id TEXT, created_by_topic_id TEXT, assigned_topic_id TEXT, dispatch_state TEXT, archived INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT)");
  setGoal(db, { topicId: PAUSED_TOPIC_ID, content: "finish the thing" });
  judged = 0;
  nudges = [];
  timers = [];
});

describe("goal nudge vs a card the chat opened", () => {
  test.each(["todo", "in_progress"])("a %s card: no judge, no nudge, a check-in is armed", async (status) => {
    card({ status });
    expect(await loop()(turn)).toBe("background");
    expect(judged).toBe(0);
    expect(nudges).toHaveLength(0);
    expect(timers).toHaveLength(1);
  });

  test("the opener falls back to created_by_topic_id, as the outcome wake does", async () => {
    card({ status: "in_progress", origin: null, createdBy: PAUSED_TOPIC_ID });
    expect(await loop()(turn)).toBe("background");
  });

  test.each([
    ["in backlog", { status: "backlog" }],
    ["in review", { status: "review" }],
    ["done", { status: "done" }],
    ["failed", { status: "in_progress", dispatch: "failed" }],
    ["archived", { status: "in_progress", archived: 1 }],
    ["of another chat", { status: "in_progress", origin: "other-chat", createdBy: PAUSED_TOPIC_ID }],
    ["the chat itself works", { status: "in_progress", assigned: PAUSED_TOPIC_ID }],
  ])("a card %s owes nothing: the chat is nudged", async (_name, o) => {
    card(o);
    expect(await loop()(turn)).toBe("continued");
    expect(nudges).toHaveLength(1);
  });

  test("the check-in tells the model the work still runs", async () => {
    card({ status: "in_progress" });
    await loop()(turn);
    await timers[0]!();
    await Bun.sleep(5);
    expect(nudges[0]).toContain("still running");
  });
});
