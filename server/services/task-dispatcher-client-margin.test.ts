/**
 * THE QUOTA MARGIN FOR CLIENT WORK, in three cases: the window read is the
 * account's own (the quota history), a live client chat stops new cards at 70%,
 * and past 70% only client and urgent cards start.
 *
 * @covers HOLD-33
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearPlanUsage, recordPlanUsage, planUsage, dispatchBrakes, claudeEarlyStop } from "../lib/provider-hold";

import { anyLiveClientChat } from "../lib/client-chat";
import { sampleQuotaOnce } from "../usage/quota-sampler";
import { parseHubBudgets, setHubBudgetSnapshotForTests, isClientFolder } from "../usage/hub-project-budget";
import { Database } from "bun:sqlite";
import { createTaskService, type TaskService } from "./tasks";
import { createTaskDispatcher, type DispatcherDeps } from "./task-dispatcher";
import type { TurnEndInfo } from "../providers/stop-reason";
import { TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../db/test-schema";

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
    dispatch_mcp TEXT,
    dispatch_retry_cap INTEGER, dispatch_retry_backoff_s INTEGER,
    max_agents_auto INTEGER, dispatch_fanout INTEGER,
    agent_cost_cap_cents INTEGER NOT NULL DEFAULT 0,
    agent_cost_cap_cents_24h INTEGER NOT NULL DEFAULT 0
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
  return db;
}

const PID = "alpha-abc123";
let seq = 0;

function seedTask(db: Database, id: string, opts: { model?: string; costCents?: number; priority?: number } = {}): string {
  const ts = new Date(Date.now() + ++seq).toISOString();
  db.run(
    `INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, dispatch_attempts, priority, model, agent_cost_cents)
     VALUES (?, ?, ?, 'todo', ?, ?, 0, ?, ?, ?)`,
    [id, PID, "task " + id, ts, ts, opts.priority ?? 2, opts.model ?? null, opts.costCents ?? 0],
  );
  return id;
}

function harness(overrides: Partial<DispatcherDeps> = {}) {
  const db = freshDb();
  const svc: TaskService = createTaskService(db);
  const turns: { sessionKey: string; content: string }[] = [];

  const deps: DispatcherDeps = {
    svc,
    resolveProject: () => ({ path: "/tmp/alpha", projectStoreId: "store-1" }),
    createTopic: () => {
      const n = turns.length + 1;
      db.run("INSERT OR IGNORE INTO topics (id) VALUES (?)", [`t-${n}`]);
      return { topicId: `t-${n}`, sessionKey: `topic:sk${n}` };
    },
    archiveTopic: () => {},
    getLastAgentText: () => ({ text: "riassunto", id: "m-riassunto" }),
    runTurn: (sessionKey, content) => {
      turns.push({ sessionKey, content });
      return Promise.resolve<TurnEndInfo | void>(undefined);
    },
    broadcast: () => {},
    graceMs: 0,
    retryBackoffMs: 0,
    log: () => {},
    // No other engine to move to: the margin's wait is measured here. The brake
    // moving a card onto a free Codex is in task-dispatcher-fallback.test.ts.
    fallbackOrder: () => ["claude"],
    ...overrides,
  };
  const dispatcher = createTaskDispatcher(deps);
  return {
    db, svc, dispatcher, turns,
    task: (id: string) => svc.get(id)?.task,
    comments: (id: string) => (svc.get(id)?.comments ?? []).map((c) => c.content),
  };
}

const flush = async (n = 12) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

function board(h: ReturnType<typeof harness>): void {
  h.svc.updateBoardSettings(PID, { autoDispatch: true, dispatchUseWorktree: false });
  h.svc.setGlobalCap({ auto: false, max: 4 });
}


const HOUR = 3_600_000;



const resetAhead = () => Date.now() + HOUR;

describe("freno quota per le chat dei clienti", () => {
  let dir = "";
  const prevDir = process.env.TOPICS_USAGE_HISTORY_DIR;
  beforeEach(() => {
    clearPlanUsage();
    dir = mkdtempSync(join(tmpdir(), "quota-"));
    process.env.TOPICS_USAGE_HISTORY_DIR = dir;
  });
  afterEach(() => {
    clearPlanUsage();
    if (prevDir === undefined) delete process.env.TOPICS_USAGE_HISTORY_DIR; else process.env.TOPICS_USAGE_HISTORY_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it("la finestra delle 5 ore e' quella dell'account letto, senza turni nel memo", () => {
    const t = Math.floor(Date.now() / 1000);
    writeFileSync(join(dir, "history.jsonl"), JSON.stringify({ t, s: { "claude|claude4|7d": 30, "claude|claude4|5h": 56 }, r: { "claude|claude4|5h": Math.floor(resetAhead() / 1000) } }) + "\n");
    expect(planUsage()?.fiveHour?.utilization).toBe(56);
    expect(claudeEarlyStop(Date.now(), 50)?.utilization).toBe(56);
    expect(dispatchBrakes()).toEqual([]);
  });

  it("con una chat cliente viva, al 70% non parte nessuna card", async () => {
    const h = harness({ liveClientTurn: () => true, isClientProject: () => true });
    board(h);
    seedTask(h.db, "c1");
    recordPlanUsage({ fiveHour: { utilization: 72, resetsAtMs: resetAhead() }, sevenDay: null });
    await h.dispatcher.tick(PID); await flush();
    expect(h.turns.length).toBe(0);
    expect(h.task("c1")!.status).toBe("todo");
    expect(h.task("c1")!.dispatchError).toContain("chat cliente");
  });

  it("sopra il 70% senza chat parte solo il lavoro dei clienti e le card urgenti", async () => {
    const other = harness({ liveClientTurn: () => false, isClientProject: () => false });
    board(other);
    seedTask(other.db, "o1", { priority: 0 });
    recordPlanUsage({ fiveHour: { utilization: 75, resetsAtMs: resetAhead() }, sevenDay: null });
    await other.dispatcher.tick(PID); await flush();
    expect(other.turns.length).toBe(0);
    expect(other.task("o1")!.dispatchError).toContain("clienti");

    const normal = harness({ isClientProject: () => false });
    board(normal);
    seedTask(normal.db, "n1", { priority: 2 });
    await normal.dispatcher.tick(PID); await flush();
    expect(normal.turns.length).toBe(0);
    expect(normal.task("n1")!.dispatchError).toContain("clienti");

    const urgent = harness({ isClientProject: () => false });
    board(urgent);
    seedTask(urgent.db, "u1", { priority: 3 });
    await urgent.dispatcher.tick(PID); await flush();
    expect(urgent.turns.length).toBeGreaterThanOrEqual(1);

    const client = harness({ isClientProject: () => true });
    board(client);
    seedTask(client.db, "k1");
    await client.dispatcher.tick(PID); await flush();
    expect(client.turns.length).toBeGreaterThanOrEqual(1);
  });

  it("il freno legge l'account in uso, non la lettura piu' recente di un altro", async () => {
    const t = Math.floor(Date.now() / 1000);
    const file = join(dir, "history.jsonl");
    const reset = Math.floor(resetAhead() / 1000);
    // The login in use is sampled first (it records its own label), then another account writes an idle reading newer than it.
    await sampleQuotaOnce({ file, nowMs: (t - 60) * 1000, account: async () => "claude4", read: async () => ({ fiveHour: { utilization: 41, resetsAtMs: reset * 1000 }, sevenDay: { utilization: 30, resetsAtMs: null } }) as never });
    writeFileSync(file, `${JSON.stringify({ t, s: { "claude|claude3|7d": 5, "claude|claude3|5h": 0 }, r: { "claude|claude3|5h": reset } })}\n`, { flag: "a" });
    expect(planUsage()?.fiveHour?.utilization).toBe(41);
  });

  it("cliente e' solo chi il hub marca client: true; la priorita' alta non basta, una chat CLIENT_A viva ferma le card interne", async () => {
    const projects = parseHubBudgets({ projects: {
      "project-b": { priority: "alta", match: ["project-b"] },
      clientA: { client: true, match: ["client-a-defense"] },
    } }, null);
    expect(projects.find((p) => p.name === "project-b")?.client).toBeUndefined();
    setHubBudgetSnapshotForTests(projects);
    try {
      expect(isClientFolder("/work/project-b")).toBe(false);
      expect(isClientFolder("/work/client-a-defense")).toBe(true);
      // The boot wiring: a live turn on the CLIENT_A topic is a client's chat.
      const h = harness({ liveClientTurn: () => isClientFolder("/work/client-a-defense"), isClientProject: () => isClientFolder("/work/project-b") });
      board(h);
      seedTask(h.db, "i1", { priority: 2 });
      recordPlanUsage({ fiveHour: { utilization: 72, resetsAtMs: resetAhead() }, sevenDay: null });
      await h.dispatcher.tick(PID); await flush();
      expect(h.turns.length).toBe(0);
      expect(h.task("i1")!.dispatchError).toContain("chat cliente");
    } finally {
      setHubBudgetSnapshotForTests(null);
    }
  });

  it("il turno di una card, anche di un progetto cliente, non e' una chat cliente viva", () => {
    const facts = () => ({ projectPath: "/work/client-a-defense" });
    const projects = parseHubBudgets({ projects: { clientA: { client: true, match: ["client-a-defense"] } } }, null);
    setHubBudgetSnapshotForTests(projects);
    try {
      expect(anyLiveClientChat(["card-session"], facts, () => true, () => [])).toBe(false);
      expect(anyLiveClientChat(["chat-session"], facts, () => false, () => [])).toBe(true);
    } finally {
      setHubBudgetSnapshotForTests(null);
    }
  });
});
