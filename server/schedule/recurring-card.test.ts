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
import { createScheduleEngine, type ActionExecutor } from "./engine";
import { createCardAction } from "./card-action";
import { convertAgentJobToCard } from "./convert-agent-job";
import { reportClosesItself } from "./recurring-report";
import { createTaskService } from "../services/tasks";
import { freshDb, PID } from "../services/tasks-test-db";

const MIGRATIONS = ["20261014225051-scheduled-cards.sql", "20261121105631-scheduled-jobs.sql", "20261126180000-scheduled-delivery-guards.sql", "20261128222054-scheduled-jobs-next-run-zone.sql", "20261129120000-scheduled-jobs-shadow.sql", "20261224000304-scheduled-job-unsigned-start.sql", "20261224163314-scheduled-job-switched-off-by.sql"];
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

describe("SCHED-11: what makes a delivery a report the system closes", () => {
  const REPORT = { hasRealQuestion: false, summary: "Three cards closed this week." };
  const setAction = (action: object | string) =>
    db.run("UPDATE scheduled_jobs SET action_json = ? WHERE id = 'j1'", [typeof action === "string" ? action : JSON.stringify(action)]);

  test("a card born from a job with a prompt, with a summary, no question and no code, closes", () => {
    insertJob("j1", { kind: "card", text: "Weekly report", status: "todo", labels: [], prompt: "Summarise the week" });
    const { card } = tickOnce();
    expect(reportClosesItself(db, card.id, REPORT)).toBe(true);
    expect(reportClosesItself(db, card.id, { ...REPORT, summary: "   " })).toBe(false);
    expect(reportClosesItself(db, card.id, { ...REPORT, summary: null })).toBe(false);
    expect(reportClosesItself(db, card.id, { ...REPORT, hasRealQuestion: true })).toBe(false);
  });

  test("a card with a commit, or only a branch, carries code and stays", () => {
    insertJob("j1", { kind: "card", text: "Weekly report", status: "todo", labels: [], prompt: "Summarise the week" });
    const { card } = tickOnce();
    db.run("UPDATE tasks SET delivery_commit = 'abc123' WHERE id = ?", [card.id]);
    expect(reportClosesItself(db, card.id, REPORT)).toBe(false);
    db.run("UPDATE tasks SET delivery_commit = NULL, delivery_branch = 'topics/report' WHERE id = ?", [card.id]);
    expect(reportClosesItself(db, card.id, REPORT)).toBe(false);
  });

  test("a job with a blank prompt, a job of another kind, or an unreadable action is not a recurrence of agent work", () => {
    insertJob("j1", { kind: "card", text: "Weekly report", status: "todo", labels: [], prompt: "Summarise the week" });
    const { card } = tickOnce();
    setAction({ kind: "card", text: "Weekly report", status: "todo", labels: [], prompt: "   " });
    expect(reportClosesItself(db, card.id, REPORT)).toBe(false);
    setAction({ kind: "agent", prompt: "Summarise the week", chatMode: "fresh" });
    expect(reportClosesItself(db, card.id, REPORT)).toBe(false);
    setAction("{not json");
    expect(reportClosesItself(db, card.id, REPORT)).toBe(false);
  });

  test("a card no run made, a card that does not exist, and a database without the scheduling tables do not close", () => {
    const tasks = createTaskService(db, { now: () => current.toISOString() });
    const plain = tasks.create({ projectId: PID, text: "By hand", status: "todo" });
    expect(reportClosesItself(db, plain.id, REPORT)).toBe(false);
    expect(reportClosesItself(db, "no-such-card", REPORT)).toBe(false);
    const narrow = freshDb();
    narrow.query("INSERT INTO projects (id, path) VALUES (?, 'board-dir')").run(PID);
    const card = createTaskService(narrow, { now: () => current.toISOString() }).create({ projectId: PID, text: "Narrow", status: "todo" });
    expect(reportClosesItself(narrow, card.id, REPORT)).toBe(false);
  });
});

describe("SCHED-12: an agent job becomes a card job only on a confirmed board", () => {
  const agentAction = { kind: "agent", prompt: "Summarise the week", chatMode: "fresh", model: "model-x" };
  const action = () => JSON.parse((db.query("SELECT action_json FROM scheduled_jobs WHERE id = 'j1'").get() as { action_json: string }).action_json);
  const row = () => db.query("SELECT id, project_id, deliver_json, schedule_json FROM scheduled_jobs WHERE id = 'j1'").get() as Record<string, string>;

  beforeEach(() => {
    insertJob("j1", agentAction, null);
    db.run("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at) VALUES ('r1', 'j1', 'k1', '2026-10-12T07:00:00.000Z', 'ok', 'x')");
  });

  test("refused without a board, or on a board that does not exist, and nothing changes", () => {
    expect(() => convertAgentJobToCard(db, "j1", null)).toThrow(/Name the destination board/);
    expect(() => convertAgentJobToCard(db, "j1", "   ")).toThrow(/Name the destination board/);
    expect(() => convertAgentJobToCard(db, "j1", "no-such-board")).toThrow(/does not exist/);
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
    expect(() => convertAgentJobToCard(db, "j2", PID)).toThrow(/Only an agent job/);
  });

  test("a job that runs as a registry agent converts and keeps its agent", () => {
    insertJob("j3", { ...agentAction, agentId: "reporter" }, null);
    expect(convertAgentJobToCard(db, "j3", PID)).toMatchObject({ kind: "card", agentId: "reporter" });
    const after = db.query("SELECT action_json, project_id FROM scheduled_jobs WHERE id = 'j3'").get() as { action_json: string; project_id: string | null };
    expect(JSON.parse(after.action_json)).toMatchObject({ kind: "card", agentId: "reporter" });
    expect(after.project_id).toBe(PID);
  });

  test("a job with a run in flight is refused and stays an agent job", () => {
    db.run("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at) VALUES ('r2', 'j1', 'k2', '2026-10-19T07:00:00.000Z', 'running', 'x')");
    expect(() => convertAgentJobToCard(db, "j1", PID)).toThrow(/in flight/);
    expect(action().kind).toBe("agent");
  });

  test("a deleted job is not found", () => {
    db.run("UPDATE scheduled_jobs SET deleted_at = 'x' WHERE id = 'j1'");
    expect(() => convertAgentJobToCard(db, "j1", PID)).toThrow(/not found/);
  });

  test("a job without a model gets a card action with no model key, and the board is trimmed", () => {
    insertJob("j4", { kind: "agent", prompt: "Summarise the week", chatMode: "fresh" }, null);
    const made = convertAgentJobToCard(db, "j4", `  ${PID}  `);
    expect(made).toEqual({ kind: "card", text: "Weekly report", status: "todo", labels: [], prompt: "Summarise the week" });
    expect((db.query("SELECT project_id FROM scheduled_jobs WHERE id = 'j4'").get() as { project_id: string }).project_id).toBe(PID);
  });

  test("without a confirmation the job still runs, after it the occurrence makes one card and never runs twice", () => {
    let agentCalls = 0;
    const agent: ActionExecutor = { atomic: false, start() { agentCalls++; return { status: "ok" }; } };
    const tasks = createTaskService(db, { now: () => current.toISOString() });
    const engine = createScheduleEngine(db, { executors: { agent, card: createCardAction(db, tasks) }, now: () => current });
    const cards = () => (db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

    // Refused: no board was confirmed, so the agent job keeps running at its time.
    expect(() => convertAgentJobToCard(db, "j1", null)).toThrow();
    current = new Date("2026-10-19T07:00:00.000Z");
    engine.tick();
    expect(agentCalls).toBe(1);
    expect(cards()).toBe(0);

    convertAgentJobToCard(db, "j1", PID);
    // The next Monday at 09:00 in Rome, after the switch to winter time.
    current = new Date("2026-10-26T08:00:00.000Z");
    engine.tick();
    engine.tick();
    expect(cards()).toBe(1);
    expect(agentCalls).toBe(1);
    const card = db.query("SELECT project_id, description FROM tasks").get() as { project_id: string; description: string };
    expect(card).toEqual({ project_id: PID, description: "Summarise the week" });
  });
});
