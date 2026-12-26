/**
 * The bench of the status changes: the reading bench plus the modules of other
 * cards that `status.ts` calls, answering as `src/fake/status.rs` does.
 */
import { mock } from "bun:test";
import type { Database } from "bun:sqlite";
import { bench, card, currentAnswers, insert, recordCall } from "./query-bench";

export { card, comment, insert, NOW, PID } from "./query-bench";

const S = "../../../server/";
const restore: Array<() => void> = [];

async function stub(path: string, replace: Record<string, unknown>) {
  const real = { ...(await import(path)) } as Record<string, unknown>;
  mock.module(path, () => ({ ...real, ...replace }));
  restore.push(() => mock.module(path, () => real));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const a = () => currentAnswers() as Any;

const globalRow = (db: Database, columns: string) =>
  db.query(`SELECT ${columns} FROM board_settings WHERE project_id = '*'`).get() as Any;

async function install() {
  await stub(`${S}services/visual-ok-gate`, { asksSightOk: (ask: string) => !!a().sightAsk && !!ask?.includes(a().sightAsk) });
  await stub(`${S}services/visual-zone-check`, {
    readThreadMedia: () => [],
    runZoneCheck: () => {
      const z = a().zoneRed;
      return z ? { status: "red", reason: z.reason, before: z.files[0], after: z.files[1], mapPath: z.files[2] } : { status: "ok" };
    },
  });
  await stub(`${S}services/delivery-feedback`, {
    collectFeedback: () => [],
    unansweredFeedback: () => Array.from({ length: a().feedback ?? 0 }),
    formatFeedbackList: (list: unknown[]) => `- ${list.length} open`,
  });
  await stub(`${S}services/tasks/review-bounce`, {
    capReviewBounce: (svc: Any, _db: unknown, row: Any, current: string, taskId: string, patch: Any, actor: string, by: string) => {
      const verdict = a().bounce;
      if (!verdict || row.parent_task_id || current !== "review" || !patch.status || patch.status === "review") return patch;
      recordCall(["capReviewBounce", taskId, patch.status, actor, by]);
      if (verdict.note) svc.addComment({ taskId, author: "system", kind: "service", content: verdict.note });
      const next = { ...patch };
      if (verdict.description !== undefined) next.description = verdict.description;
      if (verdict.refused) { next.status = undefined; next.stage = undefined; }
      return next;
    },
  });
  await stub(`${S}services/review-discord-thread`, {
    openReviewThread: (_db: unknown, c: unknown) => { recordCall(["openReviewThread", c]); },
  });
  await stub(`${S}schedule/recurring-report`, {
    reportClosesItself: (_db: unknown, _id: string, d: Any) => !!a().reportCloses && !d.hasRealQuestion && d.summary !== undefined,
  });
  await stub(`${S}mail/waits/claim-hold`, {
    mailWaitHoldSql: () => (a().mailHold ? "AND tasks.wait_reason IS NOT 'mail-wait:open'" : ""),
  });
  await stub(`${S}services/node-child-run`, {
    isNodeChildRun: (t: Any) => !!t.claudeTaskId && t.claudeTaskId === a().nodeChild,
  });
  await stub(`${S}services/agent-census`, { liveAgentCount: () => a().liveAgents ?? 0 });
  await stub(`${S}services/dispatch-capacity`, {
    readGlobalCap: (db: Database) => {
      const r = globalRow(db, "max_agents, max_agents_auto");
      return { max: r?.max_agents ?? null, auto: r?.max_agents_auto ?? null };
    },
    readSpendCaps: (db: Database) => {
      const r = globalRow(db, "agent_cost_cap_cents AS t, agent_cost_cap_cents_24h AS d");
      return { perTaskCents: r?.t ?? 0, perDayCents: r?.d ?? 0 };
    },
    readChecksMemFloorGB: (db: Database) => globalRow(db, "checks_mem_floor_gb AS f")?.f ?? 3,
  });
  // The stage rule is `side/cards`'; the fake of the port accepts or refuses as told.
  await stub(`${S}services/board-workflow`, {
    checkStage: (_c: unknown, stage: string) => (a().stageError ? { error: a().stageError } : { stage }),
  });
  await stub(`${S}db/notification-log`, {
    markTargetNotificationsSeen: (_kind: string, id: string) => (recordCall(["notificationsSeen", id]), 0),
  });
}

/** Columns and tables the status changes meet beyond the reading bench. */
function extend(db: Database) {
  const have = new Set((db.query("PRAGMA table_info(board_settings)").all() as Array<{ name: string }>).map((c) => c.name));
  for (const column of [
    "max_agents_mode TEXT", "machine_budget_share REAL", "agent_cost_cap_cents INTEGER",
    "agent_cost_cap_cents_24h INTEGER", "checks_mem_floor_gb INTEGER",
  ]) if (!have.has(column.split(" ")[0]!)) db.run(`ALTER TABLE board_settings ADD COLUMN ${column}`);
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'app_settings'").get()) {
    db.run("CREATE TABLE app_settings (id INTEGER PRIMARY KEY, auto_dispatch INTEGER)");
    db.run("INSERT INTO app_settings (id, auto_dispatch) VALUES (1, 0)");
  }
  db.run("CREATE TABLE IF NOT EXISTS agent_spend (at TEXT, cents INTEGER, unpriced_cost_tokens INTEGER)");
}

export async function statusBench(seed: (db: Database) => void) {
  await install();
  const b = await bench((db) => {
    extend(db);
    seed(db);
  });
  return {
    open: b.open,
    stop() {
      b.stop();
      for (const undo of restore.splice(0).reverse()) undo();
    },
  };
}

export { card as seedCard, insert as seedRow };
