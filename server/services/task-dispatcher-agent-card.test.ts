/**
 * @covers SCHED-14
 *
 * A card that names a registry agent (`tasks.agent_id`) runs in that agent's
 * workspace, with no worktree. Kept apart from task-dispatcher.test.ts so the
 * file does not grow past its check:bloat ceiling.
 */
import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { createTaskService } from "./tasks";
import { createTaskDispatcher, type DispatcherDeps } from "./task-dispatcher";
import { createTaskAttemptStore } from "./task-attempts";
import { TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../db/test-schema";

const PID = "alpha-abc123";

function setup(agentWorkspace: DispatcherDeps["agentWorkspace"], extra: Partial<DispatcherDeps> = {}) {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY)");
  db.run(TASKS_DDL);
  db.run(TASKS_FK_STUBS_DDL);
  db.run(TASK_LABELS_DDL);
  db.run(`CREATE TABLE board_settings (
    project_id TEXT PRIMARY KEY, require_approval_for_done INTEGER DEFAULT 0,
    require_review_before_done INTEGER DEFAULT 0, block_status_with_pending INTEGER DEFAULT 0,
    only_lead_can_change_status INTEGER DEFAULT 0, max_agents INTEGER DEFAULT 5, auto_expire_hours INTEGER DEFAULT 24,
    auto_dispatch INTEGER NOT NULL DEFAULT 0, dispatch_effort TEXT NOT NULL DEFAULT 'medium', dispatch_model TEXT,
    dispatch_use_worktree INTEGER NOT NULL DEFAULT 1, dispatch_timeout_min INTEGER NOT NULL DEFAULT 20,
    dispatch_idle_min INTEGER NOT NULL DEFAULT 5, dispatch_mcp TEXT,
    dispatch_retry_cap INTEGER, dispatch_retry_backoff_s INTEGER, review_checks TEXT,
    max_agents_auto INTEGER, dispatch_fanout INTEGER, dispatch_paused INTEGER NOT NULL DEFAULT 0
  )`);
  db.run(`CREATE TABLE task_attempts (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL, topic_id TEXT, worktree_id TEXT, branch TEXT, model TEXT,
    state TEXT NOT NULL DEFAULT 'running', commit_sha TEXT, files_changed INTEGER,
    insertions INTEGER, deletions INTEGER, summary TEXT, error TEXT,
    agent_ms INTEGER NOT NULL DEFAULT 0, agent_tokens INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, ended_at TEXT, selected_at TEXT, UNIQUE (task_id, idx)
  )`);
  db.run(`CREATE TABLE task_comments (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT NOT NULL DEFAULT 'user',
    content TEXT NOT NULL, mentions TEXT, media TEXT, created_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'comment', message_id TEXT
  )`);
  db.run(`CREATE TABLE approvals (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, requested_by TEXT NOT NULL,
    approval_type TEXT NOT NULL, from_status TEXT, to_status TEXT, confidence_score REAL,
    rubric_scores TEXT, justification TEXT, status TEXT NOT NULL DEFAULT 'pending',
    reviewed_by TEXT, review_comment TEXT, created_at TEXT NOT NULL, reviewed_at TEXT, expires_at TEXT
  )`);
  const svc = createTaskService(db);
  const worktreesCreated: string[] = [];
  const topicsCreated: { projectPath: string; worktreeId?: string }[] = [];
  const deps: DispatcherDeps = {
    svc,
    attempts: createTaskAttemptStore(db),
    resolveProject: () => ({ path: "/work/board", projectStoreId: "store-1" }),
    agentWorkspace,
    createTopic: (opts) => {
      topicsCreated.push({ projectPath: opts.projectPath, worktreeId: opts.worktreeId });
      const n = topicsCreated.length;
      db.run("INSERT OR IGNORE INTO topics (id) VALUES (?)", [`topic-${n}`]);
      return { topicId: `topic-${n}`, sessionKey: `topic:sk${n}` };
    },
    createWorktree: async (storeId) => { worktreesCreated.push(storeId); return `wt-${storeId}`; },
    runTurn: () => new Promise(() => {}),
    broadcast: () => {},
    graceMs: 10,
    retryBackoffMs: 0,
    log: () => {},
    ...extra,
  };
  const dispatcher = createTaskDispatcher(deps);
  svc.updateBoardSettings(PID, { autoDispatch: true, dispatchUseWorktree: true });
  db.run("INSERT INTO machines (id) VALUES ('pc-node')");
  const ts = new Date().toISOString();
  return { db, dispatcher, worktreesCreated, topicsCreated, seed: (agentId: string, machineId: string | null = null) => {
    db.run(
      "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, agent_id, machine_id) VALUES ('t1', ?, 'task', 'todo', ?, ?, ?, ?)",
      [PID, ts, ts, agentId, machineId],
    );
  } };
}

const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

describe("task-dispatcher: card with a registry agent", () => {
  it("SCHED-14: runs in that agent's workspace, with no worktree", async () => {
    const h = setup((id) => (id === "reporter" ? "/agents/reporter" : null));
    h.seed("reporter");
    await h.dispatcher.tick(PID);
    await flush();
    expect(h.worktreesCreated.length).toBe(0);
    expect(h.topicsCreated[0].projectPath).toBe("/agents/reporter");
    expect(h.topicsCreated[0].worktreeId).toBeUndefined();
  });

  it("SCHED-14b: an agent that is not in the registry parks the card and nothing runs", async () => {
    const h = setup(() => null);
    h.seed("gone");
    await h.dispatcher.tick(PID);
    await flush();
    expect(h.topicsCreated.length).toBe(0);
    expect(h.worktreesCreated.length).toBe(0);
  });

  it("SCHED-14c: a card born on a board whose default machine is a remote node still runs in the agent's workspace here", async () => {
    const remoteRuns: unknown[] = [];
    const node = {
      createRun: ({ body }: { body: unknown }) => { remoteRuns.push(body); return Promise.resolve({ runId: "run-1" }); },
      readRun: async () => ({ status: "in_progress", dispatchState: "working", dispatchError: null, comments: [], deliveryBranch: null, deliveryCommit: null, baseSha: null, stat: null }),
      fetchBundle: async () => ({ empty: true as const }),
      cancelRun: async () => {},
      baseUrlOf: (id: string) => (id === "pc-node" ? "http://pc-node:1" : null),
      tokenOf: () => "tok",
      nameOf: () => "PC",
      localMachineId: () => "this-mac",
      originUrlOf: async () => "git@github.com:acme/alpha.git",
      plantBranch: async () => ({ planted: true, commit: "c0ffeec0ffee", commitCount: 1, reason: null }),
    } as unknown as DispatcherDeps["node"];
    const h = setup((id) => (id === "reporter" ? "/agents/reporter" : null), { node });
    h.seed("reporter", "pc-node");
    await h.dispatcher.tick(PID);
    await flush();
    expect(remoteRuns.length).toBe(0);
    expect(h.worktreesCreated.length).toBe(0);
    expect(h.topicsCreated[0]?.projectPath).toBe("/agents/reporter");
  });
});
