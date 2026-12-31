/**
 * A CARD THAT REACHES REVIEW EMPTY AFTER PROVIDER ERRORS GOES BACK TO THE QUEUE.
 *
 * Every turn died on a provider error, the agent closed with "not proceeding"
 * and the card landed in review with zero commits. Review is for a person to
 * look at work: with nothing to look at it costs a verifier and hours.
 *
 * @covers KANBAN-07
 */
import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { createTaskService, type TaskService } from "./tasks";
import { createTaskDispatcher, type DispatcherDeps } from "./task-dispatcher";
import { type TurnEndInfo } from "../providers/stop-reason";
import { TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../db/test-schema";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The bar of the card, to run on the production DB: no card in review with zero
 * files changed whose agent chat's LAST turn ended in error. `subject_attention`
 * is where the last turn of every chat is persisted (`last_turn.outcome`).
 */
const EMPTY_REVIEW_BAR_SQL = `SELECT t.id FROM tasks t
  JOIN subject_attention a ON a.subject = 'topic:' || t.assigned_topic_id
  WHERE t.status = 'review' AND COALESCE(t.delivery_files_changed, 0) = 0
    AND json_extract(a.last_turn, '$.outcome') = 'error'`;
const SUBJECT_ATTENTION_DDL = readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261003214001-subject-attention.sql"), "utf8");

function freshDb(): Database {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.run(TASKS_DDL);
  db.run(TASKS_FK_STUBS_DDL);
  db.run(TASK_LABELS_DDL);
  db.run(`CREATE TABLE board_settings (
    project_id TEXT PRIMARY KEY, require_approval_for_done INTEGER DEFAULT 0,
    require_review_before_done INTEGER DEFAULT 0, block_status_with_pending INTEGER DEFAULT 0,
    only_lead_can_change_status INTEGER DEFAULT 0, max_agents INTEGER DEFAULT 5, auto_expire_hours INTEGER DEFAULT 24,
    auto_dispatch INTEGER NOT NULL DEFAULT 0, dispatch_effort TEXT NOT NULL DEFAULT 'medium',
    dispatch_use_worktree INTEGER NOT NULL DEFAULT 1, dispatch_timeout_min INTEGER NOT NULL DEFAULT 20,
    dispatch_mcp TEXT,
    dispatch_retry_cap INTEGER, dispatch_retry_backoff_s INTEGER,
    review_checks TEXT,
    max_agents_auto INTEGER, dispatch_fanout INTEGER,
    dispatch_paused INTEGER NOT NULL DEFAULT 0
  )`);
  db.run(`CREATE TABLE task_comments (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT NOT NULL DEFAULT 'user',
    content TEXT NOT NULL, mentions TEXT, media TEXT, created_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'comment',
    message_id TEXT
  )`);
  db.run(`CREATE TABLE approvals (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, requested_by TEXT NOT NULL,
    approval_type TEXT NOT NULL, from_status TEXT, to_status TEXT, confidence_score REAL,
    rubric_scores TEXT, situation TEXT, justification TEXT, status TEXT NOT NULL DEFAULT 'pending',
    reviewed_by TEXT, review_comment TEXT, created_at TEXT NOT NULL, reviewed_at TEXT, expires_at TEXT
  )`);
  return db;
}

const PID = "alpha-abc123";

function harness(overrides: Partial<DispatcherDeps> = {}, existing?: Database) {
  const db = existing ?? freshDb();
  const svc: TaskService = createTaskService(db);
  const events: Array<{ type?: string; state?: string }> = [];
  let resolveTurn: ((info?: TurnEndInfo) => void) | null = null;

  const deps: DispatcherDeps = {
    svc,
    resolveProject: () => ({ path: "/tmp/topics-moved-mid-turn/alpha", projectStoreId: "store-1" }),
    createTopic: () => {
      db.run("INSERT OR IGNORE INTO topics (id) VALUES (?)", ["topic-1"]);
      return { topicId: "topic-1", sessionKey: "topic:sk1" };
    },
    createWorktree: async () => "wt-store-1",
    deleteWorktree: async () => {},
    runTurn: () => new Promise<TurnEndInfo | void>((res) => { resolveTurn = res; }),
    captureDelivery: async () => true,
    uncommittedInWorktree: async () => [],
    broadcast: (m) => events.push(m as { type?: string; state?: string }),
    graceMs: 10,
    retryBackoffMs: 0,
    log: () => {},
    ...overrides,
  };
  const dispatcher = createTaskDispatcher(deps);
  return {
    db, svc, dispatcher, events,
    finishTurnWith: (info: TurnEndInfo) => { resolveTurn?.(info); },
    task: (id: string) => svc.get(id)?.task,
    comments: (id: string) => svc.get(id)?.comments ?? [],
  };
}

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

type Harness = ReturnType<typeof harness>;

async function startCard(h: Harness): Promise<void> {
  h.svc.updateBoardSettings(PID, { autoDispatch: true, dispatchUseWorktree: false });
  h.svc.setGlobalCap({ auto: false, max: 5 });
  const ts = new Date().toISOString();
  h.db.run(
    "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ["t1", PID, "task t1", "todo", ts, ts],
  );
  await h.dispatcher.tick(PID);
  await flush();
}

/** One more dispatched turn: the card is in todo (requeued) and the tick picks it up again. */
async function nextTurn(h: Harness): Promise<void> {
  await h.dispatcher.tick(PID);
  await flush();
}

/** Turn 1 dies on a provider error, turn 2 ends with the card in review and the given turn end. */
async function deliverAfterError(h: Harness, last: TurnEndInfo): Promise<void> {
  await startCard(h);
  h.finishTurnWith({ end: "error", cause: "provider-error" });
  await flush();
  h.svc.addComment({ taskId: "t1", author: "agent", content: "non procedo" });
  h.db.run("UPDATE tasks SET status = 'review' WHERE id = 't1'");
  h.finishTurnWith(last);
  await flush();
}

describe("task-dispatcher: empty review after provider errors", () => {
  it("last turn errored, nothing delivered: back to todo with the reason", async () => {
    const h = harness();
    await deliverAfterError(h, { end: "error", cause: "provider-error" });
    expect(h.task("t1")?.status).toBe("todo");
    expect(h.task("t1")?.dispatchError ?? "").toContain("Consegna vuota");
  });

  it("an earlier error followed by a successful turn stays in review", async () => {
    const h = harness();
    await deliverAfterError(h, { end: "end_turn" });
    expect(h.task("t1")?.status).toBe("review");
  });

  it("uncommitted files count as work: stays in review", async () => {
    const h = harness({ uncommittedInWorktree: async () => ["a.ts"] });
    await deliverAfterError(h, { end: "error", cause: "provider-error" });
    expect(h.task("t1")?.status).toBe("review");
  });

  it("a review that asks the human something is left alone", async () => {
    const h = harness();
    await startCard(h);
    h.svc.addComment({ taskId: "t1", author: "agent", content: "```question\nQuale scelgo?\n- a\n- b\n```" });
    h.db.run("UPDATE tasks SET status = 'review' WHERE id = 't1'");
    h.finishTurnWith({ end: "error", cause: "provider-error" });
    await flush();
    expect(h.task("t1")?.status).toBe("review");
  });

  it("the retry asks Automatic to skip the provider that just failed", async () => {
    const avoided: Array<string | undefined> = [];
    const h = harness({
      topicModelSelection: () => ({ provider: "claude-code", model: null }),
      pickAutoModel: async (_t, _s, opts) => { avoided.push(opts?.avoidProvider); return { model: null }; },
    });
    await startCard(h);
    h.svc.addComment({ taskId: "t1", author: "agent", content: "non procedo" });
    h.db.run("UPDATE tasks SET status = 'review' WHERE id = 't1'");
    h.finishTurnWith({ end: "error", cause: "provider-error" });
    await flush();
    expect(h.task("t1")?.status).toBe("todo");
    await nextTurn(h);
    expect(avoided).toEqual([undefined, "claude-code"]);
  });

  it("the round count lives in the thread: two earlier notes (a restart in between) make the next empty round the last", async () => {
    const h = harness();
    await startCard(h);
    h.svc.addComment({ taskId: "t1", author: "agent", content: "non procedo" });
    for (let i = 0; i < 2; i++) h.svc.addComment({ taskId: "t1", author: "system", content: `Consegna vuota dopo errori del provider: giro ${i + 1}` });
    h.db.run("UPDATE tasks SET status = 'review' WHERE id = 't1'");
    h.finishTurnWith({ end: "error", cause: "provider-error" });
    await flush();
    expect(h.task("t1")?.status).toBe("backlog");
  });

  it("three empty rounds park the card in backlog with the reason", async () => {
    const h = harness();
    await startCard(h);
    for (let round = 1; round <= 3; round++) {
      h.svc.addComment({ taskId: "t1", author: "agent", content: `non procedo ${round}` });
      h.db.run("UPDATE tasks SET status = 'review' WHERE id = 't1'");
      h.finishTurnWith({ end: "error", cause: "provider-error" });
      await flush();
      if (round < 3) {
        expect(h.task("t1")?.status).toBe("todo");
        await nextTurn(h);
      }
    }
    expect(h.task("t1")?.status).toBe("backlog");
    expect(h.task("t1")?.dispatchError ?? "").toContain("backlog");
  });
  it("the provider to skip is read back from the thread: a restart in between still avoids it", async () => {
    const h = harness({ topicModelSelection: () => ({ provider: "codex", model: null }) });
    await startCard(h);
    h.svc.addComment({ taskId: "t1", author: "agent", content: "non procedo" });
    h.db.run("UPDATE tasks SET status = 'review' WHERE id = 't1'");
    h.finishTurnWith({ end: "error", cause: "provider-error" });
    await flush();
    expect(h.task("t1")?.status).toBe("todo");
    // A brand-new dispatcher on the same DB: nothing in memory survives.
    const avoided: Array<string | undefined> = [];
    const after = harness({
      pickAutoModel: async (_t, _s, opts) => { avoided.push(opts?.avoidProvider); return { model: null }; },
    }, h.db);
    await nextTurn(after);
    expect(avoided).toEqual(["codex"]);
  });

  it("a human comment after the empty round lifts the skip", async () => {
    const h = harness({ topicModelSelection: () => ({ provider: "codex", model: null }) });
    await startCard(h);
    h.db.run("UPDATE tasks SET status = 'review' WHERE id = 't1'");
    h.finishTurnWith({ end: "error", cause: "provider-error" });
    await flush();
    h.svc.addComment({ taskId: "t1", author: "user", content: "riprova pure" });
    const avoided: Array<string | undefined> = [];
    const after = harness({
      pickAutoModel: async (_t, _s, opts) => { avoided.push(opts?.avoidProvider); return { model: null }; },
    }, h.db);
    await nextTurn(after);
    expect(avoided).toEqual([undefined]);
  });

  it("bar: the DB query finds no empty card in review after a provider error, and does find one when it is there", async () => {
    const h = harness();
    h.db.exec(SUBJECT_ATTENTION_DDL);
    await startCard(h);
    const ts = new Date().toISOString();
    const errored = JSON.stringify({ id: "m1", outcome: "error", at: ts, detail: "provider error" });
    h.db.run("INSERT INTO subject_attention (subject, state, since, last_turn, updated_at) VALUES ('topic:topic-1', 'finished', ?, ?, ?)", [ts, errored, ts]);
    h.db.run("UPDATE tasks SET status = 'review' WHERE id = 't1'");
    h.finishTurnWith({ end: "error", cause: "provider-error" });
    await flush();
    expect(h.db.query(EMPTY_REVIEW_BAR_SQL).all()).toEqual([]);
    // Control: the same state without the cure (card left in review, topic bound) is caught by the query.
    h.db.run("UPDATE tasks SET status = 'review', assigned_topic_id = 'topic-1', delivery_files_changed = 0 WHERE id = 't1'");
    expect(h.db.query(EMPTY_REVIEW_BAR_SQL).all()).toEqual([{ id: "t1" }]);
  });
});
