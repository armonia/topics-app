/** @covers MP-DISPATCH-01 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createTaskAttemptStore } from "./task-attempts";
import { createTaskService } from "./tasks";
import { createTaskDispatcher, type DispatcherDeps } from "./task-dispatcher";
import { holdForBillingFailure, clearPlanUsage, clearProviderHold, recordPlanUsage, resetClaudeEarlyStopLift, setProviderHold, resetProviderHoldStore } from "../lib/provider-hold";
import { taskProviderForModel } from "../../shared/task-coding-models";
import type { ProvidersSnapshot } from "../../shared/types";
import type { TurnEndInfo } from "../providers/stop-reason";
import { fallbackHooks } from "./task-dispatcher-fallback-wiring";
import { TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../db/test-schema";
import { CLAUDE_NEWEST } from "../../shared/claude-model-id";

function freshDb(): Database {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.run(`CREATE TABLE topics (id TEXT PRIMARY KEY)`);
  db.run(TASKS_DDL);
  db.run(TASKS_FK_STUBS_DDL);
  db.run(TASK_LABELS_DDL);
  // The two cap columns are here with their default: the default is what this
  // file has to be able to measure, not a value written by the harness.
  db.run(`CREATE TABLE board_settings (
    project_id TEXT PRIMARY KEY, require_approval_for_done INTEGER DEFAULT 0,
    require_review_before_done INTEGER DEFAULT 0, block_status_with_pending INTEGER DEFAULT 0,
    only_lead_can_change_status INTEGER DEFAULT 0, max_agents INTEGER DEFAULT 5, auto_expire_hours INTEGER DEFAULT 24,
    auto_dispatch INTEGER NOT NULL DEFAULT 0, dispatch_effort TEXT NOT NULL DEFAULT 'medium',
    dispatch_use_worktree INTEGER NOT NULL DEFAULT 1, dispatch_timeout_min INTEGER NOT NULL DEFAULT 20,
    dispatch_mcp TEXT, dispatch_model TEXT,
    dispatch_retry_cap INTEGER, dispatch_retry_backoff_s INTEGER,
    max_agents_auto INTEGER, dispatch_fanout INTEGER,
    agent_cost_cap_cents INTEGER NOT NULL DEFAULT 0,
    agent_cost_cap_cents_24h INTEGER NOT NULL DEFAULT 0,
    dispatch_fallback_order TEXT, dispatch_client_board INTEGER NOT NULL DEFAULT 0
  )`);
  db.run(`CREATE TABLE task_fallback_moves (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    from_model TEXT, engine TEXT NOT NULL, to_model TEXT NOT NULL, effort TEXT, moved_at TEXT NOT NULL
  )`);
  db.run(`CREATE TABLE task_comments (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT NOT NULL DEFAULT 'user',
    content TEXT NOT NULL, mentions TEXT, media TEXT, created_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'comment',
    -- migration 20260904190855: the assistant row an agent said this in.
    message_id TEXT
  )`);
  db.run(`CREATE TABLE approvals (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, requested_by TEXT NOT NULL,
    approval_type TEXT NOT NULL, from_status TEXT, to_status TEXT, confidence_score REAL,
    rubric_scores TEXT, justification TEXT, status TEXT NOT NULL DEFAULT 'pending',
    reviewed_by TEXT, review_comment TEXT, created_at TEXT NOT NULL, reviewed_at TEXT, expires_at TEXT
  )`);
  db.run(`CREATE TABLE task_attempts (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL, topic_id TEXT, worktree_id TEXT, branch TEXT, model TEXT,
    state TEXT NOT NULL DEFAULT 'running',
    commit_sha TEXT, files_changed INTEGER, insertions INTEGER, deletions INTEGER,
    summary TEXT, error TEXT,
    agent_ms INTEGER NOT NULL DEFAULT 0, agent_tokens INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, ended_at TEXT, selected_at TEXT,
    UNIQUE (task_id, idx)
  )`);
  return db;
}

const PID = "hold-board";
const CLAUDE = "claude-opus-5";
const codingModel = "gpt-5.4";
const cleanups: Array<() => void> = [];
beforeEach(() => { resetProviderHoldStore(); clearProviderHold(); clearProviderHold("codex"); clearPlanUsage(); resetClaudeEarlyStopLift(); });
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  clearProviderHold(); clearProviderHold("codex"); clearPlanUsage();
});
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
/**
 * `shared` is what a RESTART looks like from here: the same database and the
 * same service clock, a brand new dispatcher whose in-memory sets are empty.
 * Without it every "boot" would also be a fresh thread, which is precisely the
 * state that hides a note rewritten once per process.
 */
function harness(defaultProvider = "topics", overrides: Partial<DispatcherDeps> = {}, shared?: { db: Database; now: () => string }) {
  const db = shared?.db ?? freshDb();
  const svc = createTaskService(db, shared ? { now: shared.now } : {});
  const attempts = createTaskAttemptStore(db);
  const snapshot: ProvidersSnapshot = {
    defaultProvider, generatedAt: new Date().toISOString(),
    providers: ["topics", "claude-code", "codex"].map(name => ({
      name, models: [name === "codex" ? codingModel : CLAUDE], status: "ready", isDefault: name === defaultProvider,
      requirements: [], fetchedAt: new Date().toISOString(),
    })),
  };
  const sessions = new Map<string, { model: string; provider: string }>();
  const starts: Array<{ model?: string; provider: string }> = [];
  const turns: Array<{ key: string; content: string }> = [];
  const ends: Array<(info: TurnEndInfo) => void> = [];
  const deps: DispatcherDeps = {
    svc, attempts, resolveProject: () => ({ path: "/tmp/hold-project", projectStoreId: "store" }),
    resolveTaskProvider: model => taskProviderForModel(model, snapshot),
    topicModelSelection: id => sessions.get(id) ?? null,
    createTopic: opts => {
      const provider = taskProviderForModel(opts.model, snapshot);
      starts.push({ model: opts.model, provider });
      const id = `topic-${starts.length}`;
      db.run("INSERT INTO topics (id) VALUES (?)", [id]);
      sessions.set(id, { model: opts.model ?? (provider === "codex" ? codingModel : CLAUDE), provider });
      return { topicId: id, sessionKey: `topic:${id.slice(0, 8)}` };
    },
    archiveTopic: () => {}, broadcast: () => {}, log: () => {}, graceMs: 0, retryBackoffMs: 5,
    runTurn: (key, content) => new Promise<TurnEndInfo>(resolve => { turns.push({ key, content }); ends.push(resolve); }),
    // The very hooks boot spreads into the dispatcher: client board, board order, persisted moves.
    ...fallbackHooks(db, svc),
    ...overrides,
  };
  const dispatcher = createTaskDispatcher(deps);
  cleanups.push(() => { dispatcher.shutdown(); if (!shared) db.close(); });
  svc.updateBoardSettings(PID, { autoDispatch: true, dispatchUseWorktree: false });
  svc.setGlobalCap({ auto: false, max: 5 });
  function task(id: string, model?: string, provider?: string) {
    const topic = provider ? `bound-${id}` : null;
    if (topic) {
      db.run("INSERT INTO topics (id) VALUES (?)", [topic]);
      sessions.set(topic, { model: model ?? CLAUDE, provider: provider! });
    }
    const now = new Date().toISOString();
    db.run(`INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, model, assigned_topic_id, dispatch_state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, PID, id, topic ? "in_progress" : "todo", now, now, model ?? null, topic, topic ? "working" : null]);
    return id;
  }
  return { db, svc, attempts, dispatcher, snapshot, starts, turns, ends, sessions, task };
}


const DAY = 86_400_000;
function codexWall(ms: number) {
  setProviderHold({ untilMs: Date.now() + ms, window: "usage_limit", reason: "Codex plan usage limit reached", provider: "codex" });
}
function claudeWeek(usedPct: number) {
  recordPlanUsage({ fiveHour: null, sevenDay: { utilization: usedPct, resetsAtMs: Date.now() + 2 * DAY } });
}
const thread = (h: ReturnType<typeof harness>, id: string) => h.svc.get(id)!.comments.map(c => c.content).join("\n");

describe("fallback when the plan is spent", () => {
  test("a Codex card with the plan gone for 3 days moves to Claude in one pass, and the thread says so", async () => {
    const h = harness();
    h.task("t1", codingModel);
    codexWall(3 * DAY);
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe(CLAUDE_NEWEST.sonnet);
    expect(thread(h, "t1")).toContain("Codex esaurito fino al");
    expect(thread(h, "t1")).toContain("passo a Claude Sonnet");
  });
  test("a wall shorter than 6 hours keeps the engine", async () => {
    const h = harness();
    h.task("t1", codingModel);
    codexWall(3_600_000);
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe(codingModel);
    expect(thread(h, "t1")).not.toContain("passo a");
  });
  test("with Claude under 30% weekly, a non-client priority 3 card waits with the date and a client card moves", async () => {
    const h = harness();
    h.task("plain", codingModel); h.task("client", codingModel);
    h.db.run("UPDATE tasks SET priority = 3");
    h.db.run("UPDATE tasks SET project_id = 'client-board' WHERE id = 'client'");
    h.svc.updateBoardSettings("client-board", { autoDispatch: true, dispatchUseWorktree: false, dispatchClientBoard: true });
    claudeWeek(80);
    codexWall(3 * DAY);
    await h.dispatcher.tick(PID); await h.dispatcher.tick("client-board"); await flush();
    expect(h.svc.get("plain")!.task.model).toBe(codingModel);
    expect(thread(h, "plain")).toContain("riparte dopo il");
    expect(h.svc.get("client")!.task.model).toBe(CLAUDE_NEWEST.sonnet);
  });
  test("a card with a bound session gets a new session on the other engine, with the old work in the thread", async () => {
    const h = harness();
    h.task("bound", codingModel, "codex");
    h.db.run("INSERT INTO task_attempts (id, task_id, idx, branch, commit_sha, summary, state, created_at) VALUES ('a1','bound',1,'topics/old-branch','abcdef1234567890','ultimo messaggio vecchio','done',?)", [new Date().toISOString()]);
    codexWall(3 * DAY);
    await h.dispatcher.tick(PID); await flush();
    await h.dispatcher.resume("bound", "continua"); await flush();
    const t = h.svc.get("bound")!;
    expect(t.task.assignedTopicId).not.toBe("bound-bound");
    expect(t.task.status).toBe("todo");
    expect(t.task.model).toBe(CLAUDE_NEWEST.sonnet);
    expect(thread(h, "bound")).toContain("topics/old-branch");
    expect(thread(h, "bound")).toContain("abcdef1234");
  });
  test("when Codex is back a card that has not started returns to its model", async () => {
    const h = harness();
    h.task("t1", codingModel);
    // One seat, taken by a busy card: t1 is moved but stays in todo.
    h.task("busy", CLAUDE); h.db.run("UPDATE tasks SET priority = 4 WHERE id = 'busy'");
    h.svc.setGlobalCap({ auto: false, max: 1 });
    codexWall(3 * DAY);
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe(CLAUDE_NEWEST.sonnet);
    clearProviderHold("codex");
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe(codingModel);
    expect(thread(h, "t1")).toContain("torna al suo modello");
  });
  test("the board's order decides which engine takes the card", async () => {
    const h = harness("topics", { engineModelIsFree: () => false, resolveTaskProvider: (m) => (m === "jcode" ? "jcode" : m === codingModel ? "codex" : "claude-code") });
    h.task("t1", codingModel);
    h.svc.updateBoardSettings(PID, { dispatchFallbackOrder: ["jcode", "claude"] });
    codexWall(3 * DAY);
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe("jcode");
    expect(thread(h, "t1")).toContain("passo a jcode");
  });
  test("jcode answering 402 or running a free model is skipped as a fallback", async () => {
    const resolve = (m?: string | null) => (m === "jcode" ? "jcode" : m === codingModel ? "codex" : "claude-code");
    const billing = harness("topics", { engineModelIsFree: () => false, resolveTaskProvider: resolve });
    billing.task("t1", codingModel);
    billing.svc.updateBoardSettings(PID, { dispatchFallbackOrder: ["jcode", "claude"] });
    holdForBillingFailure("jcode");
    codexWall(3 * DAY);
    await billing.dispatcher.tick(PID); await flush();
    // jcode rides the Claude plan, so the 402 hold also closes claude: the card stays, never on jcode.
    expect(billing.svc.get("t1")!.task.model).not.toBe("jcode");
    clearProviderHold("claude");
    const free = harness("topics", { engineModelIsFree: () => true, resolveTaskProvider: resolve });
    free.task("t1", codingModel);
    free.svc.updateBoardSettings(PID, { dispatchFallbackOrder: ["jcode", "claude"] });
    codexWall(3 * DAY);
    await free.dispatcher.tick(PID); await flush();
    expect(free.svc.get("t1")!.task.model).toBe(CLAUDE_NEWEST.sonnet);
  });
  test("the card keeps its own effort through the move and the way back", async () => {
    const h = harness();
    h.task("t1", codingModel);
    h.svc.setModel({ taskId: "t1", model: codingModel, effort: "high" });
    h.task("busy", CLAUDE); h.db.run("UPDATE tasks SET priority = 4 WHERE id = 'busy'");
    h.svc.setGlobalCap({ auto: false, max: 1 });
    codexWall(3 * DAY);
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe(CLAUDE_NEWEST.sonnet);
    expect(h.svc.get("t1")!.task.modelEffort).toBe("high");
    clearProviderHold("codex");
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe(codingModel);
    expect(h.svc.get("t1")!.task.modelEffort).toBe("high");
  });
  test("a lifted hold alone does not send the card back while the account is still near its limit", async () => {
    const h = harness();
    h.task("t1", CLAUDE);
    h.task("busy", codingModel); h.db.run("UPDATE tasks SET priority = 4 WHERE id = 'busy'");
    h.svc.setGlobalCap({ auto: false, max: 1 });
    setProviderHold({ untilMs: Date.now() + 3 * DAY, window: "usage_limit", reason: "Claude plan usage limit reached", provider: "claude" });
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe("codex");
    clearProviderHold("claude");
    // Past the client margin (70%) and under the hold threshold (90%): a plain card cannot start on Claude.
    recordPlanUsage({ fiveHour: { utilization: 80, resetsAtMs: Date.now() + 3_600_000 }, sevenDay: null });
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe("codex");
    clearPlanUsage();
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe(CLAUDE);
  });
  test("the way back survives a restart of the server", async () => {
    const h = harness();
    h.task("t1", codingModel);
    h.task("busy", CLAUDE); h.db.run("UPDATE tasks SET priority = 4 WHERE id = 'busy'");
    h.svc.setGlobalCap({ auto: false, max: 1 });
    codexWall(3 * DAY);
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe(CLAUDE_NEWEST.sonnet);
    // A brand new dispatcher over the same database: its memory is empty.
    const again = harness("topics", {}, { db: h.db, now: () => new Date().toISOString() });
    clearProviderHold("codex");
    await again.dispatcher.tick(PID); await flush();
    expect(again.svc.get("t1")!.task.model).toBe(codingModel);
  });
});

/** Claude's early stop: the five-hour window at `pct`, resetting in two hours. */
function claudeBrake(pct: number) {
  recordPlanUsage({ fiveHour: { utilization: pct, resetsAtMs: Date.now() + 2 * 3_600_000 }, sevenDay: null });
}

describe("fallback on Claude's early-stop brake", () => {
  // One seat, taken by an urgent Codex card: the card under test is moved but stays in todo.
  function oneSeat(h: ReturnType<typeof harness>) {
    h.task("busy", codingModel); h.db.run("UPDATE tasks SET priority = 4 WHERE id = 'busy'");
    h.svc.setGlobalCap({ auto: false, max: 1 });
  }
  test("the brake at 93% with Codex free moves the card to Codex, though the wait is under 6 hours", async () => {
    const h = harness();
    h.task("t1", CLAUDE);
    claudeBrake(93);
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe("codex");
    expect(thread(h, "t1")).toContain("passo a Codex");
  });
  test("the client margin brake (75%, no client card) also moves the card to Codex", async () => {
    const h = harness("topics", { isClientProject: () => false, liveClientTurn: () => false });
    h.task("t1", CLAUDE);
    claudeBrake(75);
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe("codex");
    expect(thread(h, "t1")).toContain("passo a Codex");
  });
  test("the client chat margin brake (72%, live client chat) also moves the card to Codex", async () => {
    const h = harness("topics", { isClientProject: () => false, liveClientTurn: () => true });
    h.task("t1", CLAUDE);
    claudeBrake(72);
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe("codex");
  });
  test("the brake at 93% with Codex held keeps the card waiting on Claude", async () => {
    const h = harness();
    h.task("t1", CLAUDE);
    claudeBrake(93);
    codexWall(3 * DAY);
    await h.dispatcher.tick(PID); await flush();
    const t = h.svc.get("t1")!.task;
    expect(t.model).toBe(CLAUDE);
    expect(t.status).toBe("todo");
    expect(t.assignedTopicId).toBeNull();
    expect(thread(h, "t1")).not.toContain("passo a");
  });
  test("when the brake lifts, giveBack brings the card back to Claude", async () => {
    const h = harness();
    h.task("t1", CLAUDE);
    oneSeat(h);
    claudeBrake(93);
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe("codex");
    // Still braked: the card stays on Codex.
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe("codex");
    clearPlanUsage();
    await h.dispatcher.tick(PID); await flush();
    expect(h.svc.get("t1")!.task.model).toBe(CLAUDE);
    expect(thread(h, "t1")).toContain("Claude è di nuovo disponibile");
  });
  test("a wait of days behaves as before: a Claude plan wall moves the card, a short Claude wall does not", async () => {
    const long = harness();
    long.task("t1", CLAUDE);
    setProviderHold({ untilMs: Date.now() + 3 * DAY, window: "usage_limit", reason: "Claude plan usage limit reached", provider: "claude" });
    await long.dispatcher.tick(PID); await flush();
    expect(long.svc.get("t1")!.task.model).toBe("codex");
    expect(thread(long, "t1")).toContain("Claude esaurito fino al");
    clearProviderHold("claude");
    const short = harness();
    short.task("t1", CLAUDE);
    setProviderHold({ untilMs: Date.now() + 3_600_000, window: "five_hour", reason: "Claude five-hour window spent", provider: "claude" });
    await short.dispatcher.tick(PID); await flush();
    expect(short.svc.get("t1")!.task.model).toBe(CLAUDE);
    expect(thread(short, "t1")).not.toContain("passo a");
  });
});
