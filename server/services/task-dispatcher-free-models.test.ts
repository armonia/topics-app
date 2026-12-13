/** @covers MP-DISPATCH-01, FREE-01 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createTaskAttemptStore } from "./task-attempts";
import { createTaskService } from "./tasks";
import { createTaskDispatcher, type DispatcherDeps } from "./task-dispatcher";
import { clearPlanUsage, clearProviderHold, resetProviderHoldStore } from "../lib/provider-hold";
import { taskProviderForModel } from "../../shared/task-coding-models";
import { FREE_AUTO_SELECTION, FREE_GATE_REJECT_MARK } from "../../shared/free-models";
import type { ProvidersSnapshot } from "../../shared/types";
import type { TurnEndInfo } from "../providers/stop-reason";
import { TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../db/test-schema";

// The free-models bar: a mechanical card on a board that allows it starts on a
// free model, a card on a private board never does, and two gate rejections
// send the card back to a paid model.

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
    dispatch_mcp TEXT, dispatch_model TEXT,
    dispatch_retry_cap INTEGER, dispatch_retry_backoff_s INTEGER,
    max_agents_auto INTEGER, dispatch_fanout INTEGER,
    agent_cost_cap_cents INTEGER NOT NULL DEFAULT 0,
    agent_cost_cap_cents_24h INTEGER NOT NULL DEFAULT 0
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
  db.run(`CREATE TABLE task_attempts (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL, topic_id TEXT, worktree_id TEXT, branch TEXT, model TEXT,
    state TEXT NOT NULL DEFAULT 'running', commit_sha TEXT, files_changed INTEGER, insertions INTEGER, deletions INTEGER,
    summary TEXT, error TEXT, agent_ms INTEGER NOT NULL DEFAULT 0, agent_tokens INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, ended_at TEXT, selected_at TEXT, UNIQUE (task_id, idx)
  )`);
  return db;
}

const CLAUDE = "claude-opus-5";
const cleanups: Array<() => void> = [];
beforeEach(() => { resetProviderHoldStore(); clearProviderHold(); clearPlanUsage(); });
afterEach(() => { for (const c of cleanups.splice(0)) c(); });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function harness(board: string) {
  const db = freshDb();
  const svc = createTaskService(db, {});
  const attempts = createTaskAttemptStore(db);
  const now = new Date().toISOString();
  const snapshot: ProvidersSnapshot = {
    defaultProvider: "topics", generatedAt: now,
    providers: [
      { name: "topics", models: [CLAUDE], status: "ready", isDefault: true, requirements: [], fetchedAt: now },
      { name: "jcode", models: ["free-auto", CLAUDE], status: "ready", isDefault: false, requirements: [], fetchedAt: now,
        capabilities: ["streaming", "tools", "sessions", "abort", "coding-tasks"] },
    ],
  } as ProvidersSnapshot;
  const starts: Array<{ model?: string; provider?: string }> = [];
  let picks = 0;
  const deps: DispatcherDeps = {
    svc, attempts, resolveProject: () => ({ path: `/tmp/${board}`, projectStoreId: "store" }),
    resolveTaskProvider: model => taskProviderForModel(model, snapshot),
    providersSnapshot: () => snapshot,
    automaticModelAvailable: () => true,
    pickAutoModel: async () => { picks++; return { model: CLAUDE, provider: "topics", effort: "medium", weight: "light" }; },
    createTopic: opts => {
      starts.push({ model: opts.model, provider: opts.provider });
      const id = `topic-${starts.length}`;
      db.run("INSERT INTO topics (id) VALUES (?)", [id]);
      return { topicId: id, sessionKey: `topic:${id}` };
    },
    archiveTopic: () => {}, broadcast: () => {}, log: () => {}, graceMs: 0, retryBackoffMs: 5,
    runTurn: () => new Promise<TurnEndInfo>(() => {}),
  } as DispatcherDeps;
  const dispatcher = createTaskDispatcher(deps);
  cleanups.push(() => { dispatcher.shutdown(); db.close(); });
  svc.updateBoardSettings(board, { autoDispatch: true, dispatchUseWorktree: false, dispatchModel: FREE_AUTO_SELECTION });
  svc.setGlobalCap({ auto: false, max: 5 });
  function task(id: string, text: string) {
    db.run(`INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES (?, ?, ?, 'todo', ?, ?)`,
      [id, board, text, now, now]);
    return id;
  }
  return { db, svc, dispatcher, starts, task, picks: () => picks };
}

describe("free models on mechanical cards", () => {
  test("a mechanical card on a board that allows it starts on a free model", async () => {
    const h = harness("topics-app-x1");
    h.task("translate", "Tradurre le stringhe della pagina prezzi in 11 lingue");
    await h.dispatcher.tick("topics-app-x1"); await flush();
    expect(h.starts).toEqual([{ model: "free-auto", provider: "jcode" }]);
    expect(h.picks()).toBe(0);
  });

  test("a card on the jarvis-private board never starts on a free model", async () => {
    const h = harness("jarvis-private");
    h.task("translate", "Tradurre le stringhe della pagina prezzi in 11 lingue");
    await h.dispatcher.tick("jarvis-private"); await flush();
    expect(h.starts).toEqual([{ model: CLAUDE, provider: "topics" }]);
  });

  test("a mechanical card that touches a migration stays paid", async () => {
    const h = harness("topics-app-x2");
    h.task("mig", "Scrivere la documentazione della migrazione dei dati utenti");
    await h.dispatcher.tick("topics-app-x2"); await flush();
    expect(h.starts).toEqual([{ model: CLAUDE, provider: "topics" }]);
  });

  test("two gate rejections in the thread send the card back to a paid model", async () => {
    const h = harness("topics-app-x3");
    h.task("docs", "Aggiornare la documentazione del README");
    for (const n of [1, 2]) {
      h.svc.addComment({ taskId: "docs", author: "system", kind: "comment", content: `${FREE_GATE_REJECT_MARK} (${n}/2) manca un test` });
    }
    await h.dispatcher.tick("topics-app-x3"); await flush();
    expect(h.starts).toEqual([{ model: CLAUDE, provider: "topics" }]);
    expect(h.picks()).toBe(1);
  });
});
