/**
 * A card that names a pull request waits for it (`blocked_by_pr`), through the real dispatcher.
 *
 * @covers KANBAN-PR-WAIT-01
 */
import { describe, it, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createTaskService, type TaskService } from "./tasks";
import { createTaskDispatcher, type DispatcherDeps } from "./task-dispatcher";
import { createTaskAttemptStore } from "./task-attempts";
import { createTasksRouter } from "../routes/tasks";
import { call, makeCtx } from "../routes/tasks-test-support";
import { cachedPrReader, ghPrReader, type PrSnapshot } from "../pr-waits/service";
import type { TurnEndInfo } from "../providers/stop-reason";
import { TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL, APP_SETTINGS_DDL } from "../db/test-schema";

function freshDb(): Database {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.run(`CREATE TABLE topics (id TEXT PRIMARY KEY)`);
  db.run(TASKS_DDL);
  db.run(TASKS_FK_STUBS_DDL);
  db.run(TASK_LABELS_DDL);
  db.run(`CREATE TABLE board_settings (
    project_id TEXT PRIMARY KEY, require_approval_for_done INTEGER DEFAULT 0,
    require_review_before_done INTEGER DEFAULT 0, block_status_with_pending INTEGER DEFAULT 0,
    only_lead_can_change_status INTEGER DEFAULT 0, max_agents INTEGER DEFAULT 5, auto_expire_hours INTEGER DEFAULT 24,
    auto_dispatch INTEGER NOT NULL DEFAULT 0, dispatch_effort TEXT NOT NULL DEFAULT 'medium',
    dispatch_use_worktree INTEGER NOT NULL DEFAULT 1, dispatch_timeout_min INTEGER NOT NULL DEFAULT 20,
    dispatch_idle_min INTEGER NOT NULL DEFAULT 5, dispatch_mcp TEXT,
    dispatch_retry_cap INTEGER, dispatch_retry_backoff_s INTEGER, review_checks TEXT,
    max_agents_auto INTEGER, dispatch_fanout INTEGER, dispatch_paused INTEGER NOT NULL DEFAULT 0,
    max_agents_mode TEXT, max_load_ratio REAL, max_mem_ratio REAL, machine_budget_share REAL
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
  db.run(APP_SETTINGS_DDL);
  db.run("UPDATE app_settings SET auto_dispatch = 1 WHERE id = 1");
  return db;
}

const PID = "alpha";
const dispatchers: Array<ReturnType<typeof createTaskDispatcher>> = [];
afterEach(() => { for (const d of dispatchers.splice(0)) d.shutdown(); });

const snapshot = (patch: Partial<PrSnapshot>): PrSnapshot => ({
  state: "OPEN", mergeCommit: null, inMergeQueue: false, queueState: null, queuePosition: null, ejectedReason: null, checks: null, ...patch,
});

function harness() {
  const db = freshDb();
  const svc: TaskService = createTaskService(db);
  const pulls = new Map<number, PrSnapshot>();
  const turns: string[] = [];
  const ends: Array<() => void> = [];
  let topics = 0;
  const deps: DispatcherDeps = {
    svc,
    attempts: createTaskAttemptStore(db),
    resolveProject: () => ({ path: "/tmp/alpha", projectStoreId: "store-1" }),
    createTopic: () => {
      const n = ++topics;
      db.run("INSERT OR IGNORE INTO topics (id) VALUES (?)", [`topic-${n}`]);
      return { topicId: `topic-${n}`, sessionKey: `topic:sk${n}` };
    },
    createWorktree: async (storeId) => `wt-${storeId}`,
    topicExists: () => true,
    runTurn: (sessionKey) => new Promise<TurnEndInfo | void>((resolve) => { turns.push(sessionKey); ends.push(() => resolve()); }),
    broadcast: () => {},
    graceMs: 0,
    retryBackoffMs: 0,
    log: () => {},
    prRepo: async () => "owner/name",
    readPr: async (_repo, number) => ({ ok: true, value: pulls.get(number) ?? null }),
  };
  const dispatcher = createTaskDispatcher(deps);
  dispatchers.push(dispatcher);
  svc.updateBoardSettings(PID, { autoDispatch: true, dispatchUseWorktree: false });
  const card = (pr: number) => svc.create({ projectId: PID, text: "after the pull request", status: "todo", blockedByPr: pr }).id;
  const tick = () => dispatcher.tick(PID);
  const read = (id: string) => svc.get(id)!;
  const endTurns = async () => { for (const end of ends.splice(0)) end(); await Bun.sleep(20); };
  return { db, svc, deps, dispatcher, pulls, turns, card, tick, read, endTurns };
}

describe("a card waiting for a pull request", () => {
  it("does not start while it is open, and says why", async () => {
    const h = harness();
    h.pulls.set(7, snapshot({}));
    const id = h.card(7);
    await h.tick();
    expect(h.turns).toHaveLength(0);
    expect(h.read(id).task).toMatchObject({ status: "todo", dispatchState: "waiting", blockedByPr: 7 });
    expect(h.read(id).task.dispatchError).toContain("#7");
  });

  it("starts at the first pass after the merge", async () => {
    const h = harness();
    h.pulls.set(7, snapshot({}));
    const id = h.card(7);
    await h.tick();
    h.pulls.set(7, snapshot({ state: "MERGED" }));
    await h.tick();
    expect(h.read(id).task.status).toBe("in_progress");
    expect(h.read(id).task.blockedByPr ?? null).toBeNull();
    expect(h.turns).toHaveLength(1);
  });

  it("asks a person when it is closed without merging, instead of waiting for ever", async () => {
    const h = harness();
    h.pulls.set(7, snapshot({ state: "CLOSED" }));
    const id = h.card(7);
    await h.tick();
    const got = h.read(id);
    expect(got.task).toMatchObject({ status: "review", dispatchState: "needs_input", deliveredReason: "pr_closed" });
    expect(got.comments.some((c) => c.content.includes("#7"))).toBe(true);
    expect(h.turns).toHaveLength(0);
  });

  it("follows the pull request that collected a closed one", async () => {
    const h = harness();
    h.pulls.set(7, snapshot({ state: "CLOSED", successor: 9 }));
    h.pulls.set(9, snapshot({}));
    const id = h.card(7);
    await h.tick();
    expect(h.read(id).task).toMatchObject({ status: "todo", blockedByPr: 9 });
    expect(h.turns).toHaveLength(0);
  });

  it("keeps waiting when GitHub cannot be read", async () => {
    const h = harness();
    const id = h.svc.create({ projectId: PID, text: "unreadable", status: "todo", blockedByPr: 7 }).id;
    const broken = createTaskDispatcher({
      svc: h.svc, resolveProject: () => ({ path: "/tmp/alpha", projectStoreId: "s" }), broadcast: () => {}, log: () => {},
      prRepo: async () => "owner/name", readPr: async () => ({ ok: false, error: "offline" }),
    } as unknown as DispatcherDeps);
    dispatchers.push(broken);
    await broken.tick(PID);
    expect(h.read(id).task).toMatchObject({ status: "todo", blockedByPr: 7 });
  });

  it("holds the next round when declared during a turn, and releases the window declared with it", async () => {
    const h = harness();
    h.pulls.set(7, snapshot({}));
    const id = h.svc.create({ projectId: PID, text: "declared mid-turn", status: "todo" }).id;
    await h.tick();
    h.svc.update({ taskId: id, actor: "agent", by: "agent", patch: { blockedByPr: 7 } });
    h.svc.deferForWait({ taskId: id, reason: "waiting for the pull request", minutes: 60, by: "agent" });
    await h.endTurns();
    await h.tick();
    expect(h.read(id).task.status).toBe("todo");
    h.pulls.set(7, snapshot({ state: "MERGED" }));
    await h.tick();
    expect(h.read(id).task.status).toBe("in_progress");
    expect(h.read(id).task.blockedByPr ?? null).toBeNull();
  });

  it("can be taken away by hand", async () => {
    const h = harness();
    h.pulls.set(7, snapshot({}));
    const id = h.card(7);
    await h.tick();
    h.svc.update({ taskId: id, actor: "human", by: "user", patch: { blockedByPr: null } });
    await h.tick();
    expect(h.read(id).task.status).toBe("in_progress");
  });

  for (const way of [
    { name: "the review verdict", path: (id: string) => `/api/boards/${PID}/tasks/${id}/review`, body: { decision: "reject", comment: "wait for the pull request" } },
    { name: "a comment on the card", path: (id: string) => `/api/boards/${PID}/tasks/${id}/comments`, body: { content: "wait for the pull request" } },
  ]) it(`is not resumed when ${way.name} sends it back, and starts once merged`, async () => {
    const h = harness();
    h.pulls.set(7, snapshot({}));
    const router = createTasksRouter(makeCtx(h.db, []), h.dispatcher);
    const id = h.svc.create({ projectId: PID, text: "delivered too early", status: "in_progress" }).id;
    h.db.run("INSERT INTO topics (id) VALUES ('topic-old')");
    h.db.run("UPDATE tasks SET assigned_topic_id = 'topic-old' WHERE id = ?", [id]);
    h.svc.update({ taskId: id, actor: "human", by: "user", patch: { status: "review", blockedByPr: 7 } });
    h.db.run(
      `INSERT INTO approvals (id, task_id, requested_by, approval_type, from_status, to_status, status, created_at)
       VALUES ('appr-1', ?, 'agent', 'review', 'in_progress', 'done', 'pending', 'now')`,
      [id],
    );
    const before = h.turns.length;
    const res = await call(router, "POST", way.path(id), way.body, { "X-Topics-Action-Origin": "interface" });
    expect(res!.status).toBeLessThan(300);
    await h.tick();
    expect(h.turns).toHaveLength(before);
    expect(h.read(id).task).toMatchObject({ status: "todo", dispatchState: "waiting", blockedByPr: 7 });
    h.pulls.set(7, snapshot({ state: "MERGED" }));
    await h.tick();
    expect(h.turns).toHaveLength(before + 1);
    expect(h.read(id).task.status).toBe("in_progress");
  });
});

describe("reading a pull request for a card", () => {
  const answer = (comments: Array<{ body: string; authorAssociation: string }>) => ghPrReader(async () => ({
    code: 0, err: "", out: JSON.stringify({ data: { repository: { pullRequest: { state: "CLOSED", comments: { nodes: comments } } } } }),
  }));

  it("names the pull request that collected a closed one, on a maintainer's word only", async () => {
    const read = async (body: string, authorAssociation: string) => {
      const got = await answer([{ body, authorAssociation }])("owner/name", 7);
      return got.ok ? got.value?.successor : "unreadable";
    };
    expect(await read("Dentro #9", "OWNER")).toBe(9);
    expect(await read("Superseded by #9.", "MEMBER")).toBe(9);
    expect(await read("Dentro #9", "NONE")).toBeNull();
    expect(await read("Related to #9", "OWNER")).toBeNull();
  });

  it("asks GitHub once a minute for each pull request", async () => {
    let asked = 0;
    let at = 0;
    const read = cachedPrReader(async () => { asked++; return { ok: true, value: null }; }, 60_000, () => at);
    await read("owner/name", 7);
    await read("owner/name", 7);
    expect(asked).toBe(1);
    at = 60_000;
    await read("owner/name", 7);
    expect(asked).toBe(2);
  });
});
