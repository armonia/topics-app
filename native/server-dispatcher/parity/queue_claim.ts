/**
 * One dispatch pass of Bun (real `TaskService` on an in-memory database) and of
 * Rust (fake store), the same board in both, the rows compared.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createTaskService } from "../../../server/services/tasks";
import { createTaskDispatcher, type DispatcherDeps } from "../../../server/services/task-dispatcher";
import { APP_SETTINGS_DDL, TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../../../server/db/test-schema";
import type { Driver } from "../driver";

const BOARD_DDL = `CREATE TABLE board_settings (
  project_id TEXT PRIMARY KEY, require_approval_for_done INTEGER DEFAULT 0,
  require_review_before_done INTEGER DEFAULT 0, block_status_with_pending INTEGER DEFAULT 0,
  only_lead_can_change_status INTEGER DEFAULT 0, max_agents INTEGER DEFAULT 5, auto_expire_hours INTEGER DEFAULT 24,
  auto_dispatch INTEGER NOT NULL DEFAULT 0, dispatch_effort TEXT NOT NULL DEFAULT 'medium', dispatch_model TEXT,
  dispatch_use_worktree INTEGER NOT NULL DEFAULT 1, dispatch_timeout_min INTEGER NOT NULL DEFAULT 20,
  dispatch_idle_min INTEGER NOT NULL DEFAULT 5, dispatch_mcp TEXT, dispatch_retry_cap INTEGER,
  dispatch_retry_backoff_s INTEGER, review_checks TEXT, kickoff_rules TEXT, max_agents_auto INTEGER,
  dispatch_fanout INTEGER, dispatch_paused INTEGER NOT NULL DEFAULT 0)`;
const COMMENTS_DDL = `CREATE TABLE task_comments (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT NOT NULL DEFAULT 'user', content TEXT NOT NULL,
  mentions TEXT, media TEXT, created_at TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'comment', message_id TEXT)`;

interface Card { id: string; priority?: number; status?: string; dispatchAttempts?: number; dispatchWeight?: string; blockedByTaskId?: string; dispatchDeferredUntil?: string }
interface Scenario {
  name: string;
  cards: Card[];
  cap?: number;
  settings?: { dispatchPaused?: boolean; autoDispatch?: boolean };
  machine?: { floor?: Record<string, unknown>; ownLoad?: { coreUnits: number; cores: number }; checksRunning?: number; unresolved?: boolean; capacity?: Record<string, unknown> };
  draining?: string;
  ticks?: number;
}

const PID = "p";

async function bun(s: Scenario): Promise<unknown> {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY)");
  for (const ddl of [TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL, APP_SETTINGS_DDL, BOARD_DDL, COMMENTS_DDL]) db.run(ddl);
  const svc = createTaskService(db);
  svc.updateBoardSettings(PID, { autoDispatch: true, dispatchUseWorktree: false, dispatchRetryCap: 2, ...s.settings } as never);
  svc.setGlobalCap({ auto: false, max: s.cap ?? 10 } as never);
  for (const [i, c] of s.cards.entries()) {
    const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    db.run(
      `INSERT INTO tasks (id, project_id, text, status, priority, created_at, updated_at, dispatch_attempts, dispatch_weight, blocked_by_task_id, dispatch_deferred_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [c.id, PID, c.id, c.status ?? "todo", c.priority ?? 1, ts, ts, c.dispatchAttempts ?? 0, c.dispatchWeight ?? null, c.blockedByTaskId ?? null, c.dispatchDeferredUntil ?? null],
    );
  }
  let topics = 0;
  const deps: DispatcherDeps = {
    svc,
    broadcast: () => {},
    resolveProject: () => (s.machine?.unresolved ? null : { path: "/repo", projectStoreId: "store" }),
    createTopic: () => {
      topics++;
      db.run("INSERT INTO topics (id) VALUES (?)", [`topic-${topics}`]);
      return { topicId: `topic-${topics}`, sessionKey: `topic:${topics}` };
    },
    runTurn: () => new Promise(() => {}),
    ...(s.machine?.floor ? { resourceBlock: () => s.machine!.floor as never } : {}),
    ...(s.machine?.ownLoad ? { ownLoad: () => s.machine!.ownLoad! } : {}),
    ...(s.machine?.capacity ? { capacity: () => s.machine!.capacity as never } : {}),
    ...(s.machine?.checksRunning !== undefined ? { checksRunning: () => s.machine!.checksRunning! } : {}),
  } as DispatcherDeps;
  const dispatcher = createTaskDispatcher(deps);
  if (s.draining) dispatcher.drain(s.draining);
  for (let i = 0; i < (s.ticks ?? 1); i++) {
    await dispatcher.tick(PID);
    await Bun.sleep(5);
  }
  const cards = s.cards.map((c) => {
    const got = svc.get(c.id)!;
    const claimed = got.task.status === "in_progress";
    return {
      id: c.id,
      status: got.task.status,
      attempts: got.task.dispatchAttempts,
      chip: claimed ? null : got.task.dispatchState,
      error: claimed ? null : got.task.dispatchError,
      // The real store also writes its status history lines; the fake does not.
      comments: got.comments.map((x) => x.content).filter((t) => !/^[a-z_]+→[a-z_]+$/.test(t)),
    };
  });
  dispatcher.shutdown();
  return { cards };
}

const card = (id: string, extra: Partial<Card> = {}): Card => ({ id, ...extra });
const memory = { reason: "Memoria quasi finita: 2 GB", kind: "memory", memoryFirstCardExempt: false };

const SCENARIOS: Scenario[] = [
  { name: "every card starts", cards: [card("a"), card("b"), card("c")] },
  { name: "full cap", cards: [card("a"), card("b"), card("c"), card("d")], cap: 2, ticks: 3 },
  { name: "full cap with the probe's words", cards: [card("a"), card("b")], cap: 1, machine: { capacity: { load1: 1, cores: 8, reason: "8 core" } } },
  { name: "priority decides", cards: [card("a"), card("b", { priority: 4 })], cap: 1 },
  { name: "check runs take slots", cards: [card("a"), card("b")], cap: 2, machine: { checksRunning: 1 } },
  { name: "floor hold, said once", cards: [card("a"), card("b")], machine: { floor: memory }, ticks: 3 },
  { name: "disk hold, said once", cards: [card("a")], machine: { floor: { reason: "Disco quasi pieno: 3 GB", kind: "disk", memoryFirstCardExempt: false } }, ticks: 3 },
  { name: "first seat exemption", cards: [card("a"), card("b")], machine: { floor: { reason: null, kind: null, memoryFirstCardExempt: true } }, ticks: 2 },
  { name: "heavy waits for the load", cards: [card("a", { dispatchWeight: "heavy", priority: 4 }), card("b")], machine: { ownLoad: { coreUnits: 7, cores: 8 } }, ticks: 2 },
  { name: "heavy takes the machine", cards: [card("a", { dispatchWeight: "heavy", priority: 4 }), card("b")], ticks: 2 },
  { name: "board paused", cards: [card("a")], settings: { dispatchPaused: true } },
  { name: "auto dispatch off", cards: [card("a")], settings: { autoDispatch: false } },
  { name: "draining", cards: [card("a")], draining: "land" },
  { name: "deferred and blocked wait", cards: [card("a", { dispatchDeferredUntil: "2999-01-01T00:00:00.000Z" }), card("x", { status: "backlog" }), card("b", { blockedByTaskId: "x" })] },
  { name: "spent attempts", cards: [card("a", { dispatchAttempts: 2 }), card("b", { dispatchAttempts: 2 })], ticks: 3 },
  { name: "project without a folder", cards: [card("a"), card("b")], machine: { unresolved: true } },
];

export function queueClaimCases(driver: Driver): void {
  describe("queue and claim", () => {
    for (const scenario of SCENARIOS) {
      test(scenario.name, async () => {
        const rust = await driver.call("queue_claim.run", {
          cards: scenario.cards.map(({ id, ...extra }) => ({ id, extra })),
          globalCap: { auto: false, max: scenario.cap ?? 10 },
          settings: { dispatchUseWorktree: false, dispatchRetryCap: 2, ...scenario.settings },
          machine: scenario.machine ?? {},
          draining: scenario.draining,
          ticks: scenario.ticks,
        });
        expect(rust).toEqual(await bun(scenario));
      });
    }
  });
}
