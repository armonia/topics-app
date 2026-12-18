/**
 * Recurring agent jobs as cards (change `ricorrenze-come-card`).
 *
 * @covers SCHED-10
 * @covers SCHED-11
 * @covers SCHED-12
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createScheduleEngine } from "./engine";
import { createCardAction } from "./card-action";
import { convertAgentJobToCard } from "./convert-agent-job";
import { createTaskService } from "../services/tasks";
import { freshDb, PID } from "../services/tasks-test-db";

const MIGRATIONS = ["20261014225051-scheduled-cards.sql", "20261121105631-scheduled-jobs.sql", "20261126180000-scheduled-delivery-guards.sql", "20261128222054-scheduled-jobs-next-run-zone.sql", "20261129120000-scheduled-jobs-shadow.sql"];
const DELIVER = JSON.stringify({ to: "owner" });

let db: Database;
let current: Date;

beforeEach(() => {
  db = freshDb();
  for (const file of MIGRATIONS) db.run(readFileSync(join(import.meta.dir, "../db/migrations", file), "utf8"));
  db.run("INSERT INTO topics (id) VALUES ('topic-worker')");
  db.query("INSERT OR IGNORE INTO projects (id, path) VALUES (?, 'board-dir')").run(PID);
  current = new Date("2026-10-19T06:00:00.000Z");
});

function insertJob(id: string, action: object, projectId: string | null = PID) {
  db.query(`INSERT INTO scheduled_jobs (id, name, project_id, schedule_json, action_json, deliver_json, deliver_since, policy_json, enabled, next_run_at, created_by, created_at, updated_at)
    VALUES (?, 'Weekly report', ?, ?, ?, ?, 'x', '{}', 1, '2026-10-19T07:00:00.000Z', 'human', 'x', 'x')`)
    .run(id, projectId, JSON.stringify({ kind: "cron", expr: "0 9 * * 1", tz: "Europe/Rome" }), JSON.stringify(action), DELIVER);
}

function tickOnce() {
  const tasks = createTaskService(db, { now: () => current.toISOString() });
  const engine = createScheduleEngine(db, { executors: { card: createCardAction(db, tasks) }, now: () => current });
  current = new Date("2026-10-19T07:00:00.000Z");
  engine.tick();
  const card = db.query("SELECT id, description, model, status FROM tasks ORDER BY created_at LIMIT 1").get() as { id: string; description: string | null; model: string | null; status: string };
  return { tasks, card };
}

/** The card is being worked by an agent, as the dispatcher leaves it. */
function worked(taskId: string) {
  db.run("UPDATE tasks SET status = 'in_progress', assigned_topic_id = 'topic-worker', dispatch_state = 'working' WHERE id = ?", [taskId]);
}

describe("SCHED-10: a recurring agent job is born as a card", () => {
  test("the occurrence makes a card with the prompt as description and the job's model", () => {
    insertJob("j1", { kind: "card", text: "Weekly report", status: "todo", labels: [], prompt: "Summarise the week", model: "model-x" });
    const { card } = tickOnce();
    expect(card.description).toBe("Summarise the week");
    expect(card.model).toBe("model-x");
    expect(db.query("SELECT task_id FROM scheduled_job_runs WHERE job_id = 'j1'").get()).toEqual({ task_id: card.id });
  });
});

describe("SCHED-11: a report closes itself, a question goes to review", () => {
  test("a summary with no question closes the card, done by the system", () => {
    insertJob("j1", { kind: "card", text: "Weekly report", status: "todo", labels: [], prompt: "Summarise the week" });
    const { tasks, card } = tickOnce();
    worked(card.id);
    const after = tasks.update({ taskId: card.id, actor: "agent", by: "worker", agentTopicId: "topic-worker", patch: { status: "review", summary: "Three cards closed this week." } });
    expect(after.status).toBe("done");
  });

  test("a question for a person keeps the card in review", () => {
    insertJob("j1", { kind: "card", text: "Weekly report", status: "todo", labels: [], prompt: "Summarise the week" });
    const { tasks, card } = tickOnce();
    worked(card.id);
    const after = tasks.update({ taskId: card.id, actor: "agent", by: "worker", agentTopicId: "topic-worker", patch: { status: "review", summary: "Report.", humanAsk: "Shall I archive the stale cards?" } });
    expect(after.status).toBe("review");
  });

  test("a card from a recurrence with no prompt keeps the ordinary review", () => {
    insertJob("j1", { kind: "card", text: "Check the board", status: "todo", labels: [] });
    const { tasks, card } = tickOnce();
    worked(card.id);
    const after = tasks.update({ taskId: card.id, actor: "agent", by: "worker", agentTopicId: "topic-worker", patch: { status: "review", summary: "Checked." } });
    expect(after.status).toBe("review");
  });
});

describe("SCHED-12: an agent job becomes a card job only on a confirmed board", () => {
  const agentAction = { kind: "agent", prompt: "Summarise the week", chatMode: "fresh", model: "model-x", agentId: "reporter" };
  const action = () => JSON.parse((db.query("SELECT action_json FROM scheduled_jobs WHERE id = 'j1'").get() as { action_json: string }).action_json);
  const row = () => db.query("SELECT id, project_id, deliver_json, schedule_json FROM scheduled_jobs WHERE id = 'j1'").get() as Record<string, string>;

  beforeEach(() => {
    insertJob("j1", agentAction, null);
    db.run("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at) VALUES ('r1', 'j1', 'k1', '2026-10-12T07:00:00.000Z', 'ok', 'x')");
  });

  test("refused without a board, or on a board that does not exist, and nothing changes", () => {
    expect(() => convertAgentJobToCard(db, "j1", null)).toThrow();
    expect(() => convertAgentJobToCard(db, "j1", "no-such-board")).toThrow();
    expect(action().kind).toBe("agent");
  });

  test("keeps the prompt", () => {
    convertAgentJobToCard(db, "j1", PID);
    expect(action()).toMatchObject({ kind: "card", prompt: "Summarise the week", text: "Weekly report" });
    expect(row().project_id).toBe(PID);
  });

  test("keeps the model", () => {
    convertAgentJobToCard(db, "j1", PID);
    expect(action().model).toBe("model-x");
  });

  test("keeps the recipients", () => {
    convertAgentJobToCard(db, "j1", PID);
    expect(row().deliver_json).toBe(DELIVER);
  });

  test("keeps the history: same job, same runs", () => {
    convertAgentJobToCard(db, "j1", PID);
    expect(db.query("SELECT id FROM scheduled_job_runs WHERE job_id = 'j1'").all()).toEqual([{ id: "r1" }]);
  });

  test("a command job is never converted", () => {
    insertJob("j2", { kind: "command", argv: ["true"], stdin: null, cwd: "/tmp", env: {}, timeoutSec: 10 });
    expect(() => convertAgentJobToCard(db, "j2", PID)).toThrow();
  });
});
