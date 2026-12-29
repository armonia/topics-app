/**
 * The bench of the reading and comment areas: one seeded database, the modules
 * of other cards replaced on Bun's side by the answers the Rust fake gives, and
 * `same(fn, args)` comparing what the two sides return and write.
 */
import { expect, mock } from "bun:test";
import type { Database } from "bun:sqlite";
import { freshDb } from "../../../server/services/tasks-test-db";
import type { TaskService } from "../../../server/services/tasks";
import { outcomeOf, startRust, twins } from "./harness";

export const NOW = "2026-07-09T10:00:00.000Z";

/** What the fake of `src/fake` answers; the stubs below answer the same. */
export interface Answers {
  ownerNames?: string[];
  waitOnPerson?: boolean;
  agentAsk?: string;
  waitsLine?: string;
  channelPlace?: boolean;
  pausedProject?: string;
  queueReason?: boolean;
  previewImages?: Record<string, string[]>;
  elsewhere?: Record<string, unknown>;
  reviewMinutes?: number;
  freshAgentComment?: boolean;
  /** The parsers and the words a review card's place is decided on are the real ones, not echoes. */
  realReview?: boolean;
  /** What the running process says of the review cards (`ReviewSignals`): session keys, card ids, card ids, boards. */
  liveSessions?: string[];
  queuedChecks?: string[];
  fallenLands?: string[];
  redMains?: string[];
  /** Titles of the cards whose sight a reviewer already took. */
  sights?: string[];
}

let answers: Answers = {};
let calls: unknown[] = [];

const restore: Array<() => void> = [];

/** For the stubs another area installs on top of these. */
export const currentAnswers = () => answers as Answers & Record<string, unknown>;
export const recordCall = (call: unknown) => void calls.push(call);

async function stub(path: string, replace: (real: Record<string, unknown>) => Record<string, unknown>) {
  const real = { ...(await import(path)) } as Record<string, unknown>;
  mock.module(path, () => ({ ...real, ...replace(real) }));
  restore.push(() => mock.module(path, () => real));
}

const S = "../../../server/";
type Fn = (...args: unknown[]) => unknown;

async function install() {
  await stub(`${S}services/app-settings`, () => ({ resolveOwnerNames: () => answers.ownerNames ?? [] }));
  await stub("../../../shared/waits-on-person", () => ({
    waitOnPerson: (input: unknown, comments: unknown, opts: { ownerNames: string[] }) =>
      answers.waitOnPerson ? { input, comments, owners: opts.ownerNames } : null,
    waitsLineAsk: () => answers.waitsLine ?? null,
  }));
  await stub("../../../shared/workflow", (real) => ({
    agentAskInThread: (...a: unknown[]) => (answers.realReview ? (real.agentAskInThread as Fn)(...a) : answers.agentAsk ?? null),
  }));
  await stub(`${S}services/visual-ok-gate`, () => ({
    delegatedSightOfCard: (got: { task: { text: string } }) => (answers.sights?.includes(got.task.text) ? {} : null),
  }));
  await stub("../../../shared/board-queue-reason", () => ({
    deriveQueueReason: (card: unknown, context: unknown) => (answers.queueReason ? { card, context } : null),
  }));
  await stub(`${S}services/channel-place`, () => ({ channelPlaceOf: (name: string) => (answers.channelPlace ? { group: name } : null) }));
  await stub(`${S}services/project-pause`, () => ({ projectIsPaused: (_db: unknown, id: string) => id === answers.pausedProject }));
  await stub(`${S}services/dispatch-block-signal`, () => ({
    cloudPaceHoldOf: () => null, cloudRefusalHoldOf: () => null, currentDispatchBlock: () => null,
    currentMemoryWait: () => null, heldResumeBlock: () => null, nodeWakingOf: () => null,
  }));
  await stub(`${S}services/tasks/queue-cards`, () => ({ readQueueCards: (_db: unknown, ids: string[]) => ids.map((id) => ({ id })) }));
  await stub(`${S}services/machine-capabilities`, () => ({
    requiresFromColumn: (raw: string | null) => {
      const list = (raw ?? "").split(",").filter(Boolean);
      return list.length ? list : null;
    },
  }));
  await stub(`${S}services/task-elsewhere`, () => ({
    readElsewhere: (_db: unknown, rows: Array<{ id: string }>) =>
      new Map(rows.filter((r) => answers.elsewhere?.[r.id]).map((r) => [r.id, answers.elsewhere![r.id]])),
  }));
  await stub(`${S}services/board-workflow`, (real) => ({
    readWorkflowRules: (...a: unknown[]) => ({
      ...(answers.realReview ? (real.readWorkflowRules as Fn)(...a) as object : { columns: [] }),
      scheduledReviewMinutes: answers.reviewMinutes ?? 0,
    }),
  }));
  await stub(`${S}services/tasks-checks`, (real) => ({
    parseChecksJson: (raw: string | null) => (answers.realReview ? (real.parseChecksJson as Fn)(raw) : raw ? { raw } : null),
    parseChecksProgress: (raw: string | null) => (raw === null || raw === undefined ? null : { progress: raw }),
    parseChecksCi: () => null,
  }));
  await stub(`${S}services/review-checks`, (real) => ({
    parseReviewChecks: (raw: string | null) => (answers.realReview ? (real.parseReviewChecks as Fn)(raw) : raw ? [{ name: "raw", cmd: raw }] : []),
  }));
  await stub(`${S}services/nudge-gate`, () => ({
    gateNudge: (a: { text: string; now: string; claim: { repeats: number } }) => {
      const repeats = a.claim.repeats + 1;
      return { text: `${a.text} #${repeats}`, claim: { at: a.now, fingerprint: a.text, repeats } };
    },
  }));
  await stub(`${S}lib/wake-adoption`, () => ({
    markSystemChat: (_db: unknown, topicId: string, origin: string) => calls.push(["markSystemChat", topicId, origin]),
  }));
  await stub(`${S}attention/card-sync`, () => ({ withCardAttention: (_db: unknown, service: unknown) => service }));
  await stub(`${S}services/tasks/shared-previews`, () => ({
    createSharedPreviews: () => ({
      previewOf: (s: string) => Array.from(s).slice(0, 240).join(""),
      previewImagesFor: (ids: string[]) => new Map(Object.entries(answers.previewImages ?? {}).filter(([id]) => ids.includes(id))),
      rejectedPaths: (raw: string | null) => {
        if (!raw) return [];
        try {
          const v = JSON.parse(raw);
          return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
        } catch {
          return [];
        }
      },
      promoteReviewPreview: (id: string) => calls.push(["promoteReviewPreview", id]),
      noteDuplicatePreview: (id: string, path: string) => (calls.push(["noteDuplicatePreview", id, path]), false),
      ensureDeliverySheet: () => {},
      anteprimaUtile: (s: string) => s,
    }),
  }));
  await stub(`${S}services/tasks/shared-delivery-claims`, () => ({
    createSharedDeliveryClaims: (db: Database, _opts: unknown, core: { now: () => string }) => ({
      DELIVERY_CLAIM_SLOT: "[consegna]",
      annotateDeliveryClaims: (id: string) => calls.push(["annotateDeliveryClaims", id]),
      deliveryGeneration: new Map(),
      lastTurnStart: () => null,
      hasFreshAgentComment: () => !!answers.freshAgentComment,
      markReopened: (id: string, from: string, to: string, actor: string, by: string) => {
        if ((from !== "done" && from !== "review") || to === "done" || to === from) return;
        const done = from === "done" ? "done_actor = NULL, " : "";
        const keep = actor === "human" ? "" : " AND (reopened_actor IS NULL OR reopened_actor <> 'human')";
        db.prepare(`UPDATE tasks SET ${done}reopened_at = ?, reopened_by = ?, reopened_actor = ? WHERE id = ?${keep}`)
          .run(core.now(), by || "system", actor, id);
      },
      settleReviewApproval: (id: string, outcome: string, by: string, ts: string, comment?: string | null) => {
        db.query(`UPDATE approvals SET status = ?, reviewed_by = ?, review_comment = COALESCE(?, review_comment), reviewed_at = ?
          WHERE task_id = ? AND approval_type = 'review' AND status = 'pending'`).run(outcome, by, comment ?? null, ts, id);
      },
    }),
  }));
}

export const PID = "topics-app-abc123";

/** The schema of the unit tests, with the columns and tables their reads can also meet. */
export function seedDb(): Database {
  const db = freshDb();
  for (const sql of [
    "ALTER TABLE topics ADD COLUMN name TEXT",
    "ALTER TABLE topics ADD COLUMN icon TEXT",
    "ALTER TABLE topics ADD COLUMN model TEXT",
    "ALTER TABLE topics ADD COLUMN session_key TEXT",
    "ALTER TABLE projects ADD COLUMN name TEXT",
    "ALTER TABLE projects ADD COLUMN archived INTEGER DEFAULT 0",
    "ALTER TABLE projects ADD COLUMN parent_id TEXT",
    "ALTER TABLE projects ADD COLUMN merge_mode TEXT",
    "ALTER TABLE task_comments ADD COLUMN quiet INTEGER",
    "ALTER TABLE task_comments ADD COLUMN agent_note INTEGER",
    "ALTER TABLE machines ADD COLUMN name TEXT",
    "CREATE TABLE people (id TEXT PRIMARY KEY, display_name TEXT)",
    "CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT, person_id TEXT)",
    "CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, blocks TEXT)",
  ]) db.run(sql);
  const have = new Set((db.query("PRAGMA table_info(board_settings)").all() as Array<{ name: string }>).map((c) => c.name));
  for (const column of [
    "dispatch_auto_merge INTEGER", "delegate_sight_ok INTEGER", "deploy_command TEXT", "dispatch_topics_routing INTEGER",
    "dispatch_machine_id TEXT", "dispatch_overflow INTEGER", "dispatch_stay_local INTEGER", "dispatch_placement TEXT",
    "dispatch_client_board INTEGER", "language TEXT", "dispatch_paused INTEGER", "backlog_triage INTEGER",
    "night_mode INTEGER", "night_mode_until TEXT", "night_mode_started_at TEXT",
  ]) if (!have.has(column.split(" ")[0]!)) db.run(`ALTER TABLE board_settings ADD COLUMN ${column}`);
  return db;
}

type Row = Record<string, string | number | null>;

export function insert(db: Database, table: string, row: Row) {
  const keys = Object.keys(row);
  db.query(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => row[k]!));
}

export function card(db: Database, id: string, over: Row = {}) {
  insert(db, "tasks", {
    id, project_id: PID, text: `card ${id}`, status: "todo",
    created_at: "2026-07-01T10:00:00.000Z", updated_at: "2026-07-01T10:00:00.000Z", ...over,
  });
}

let commentSeq = 0;
export function comment(db: Database, taskId: string, content: string, over: Row = {}) {
  commentSeq += 1;
  insert(db, "task_comments", {
    id: `c${commentSeq}`, task_id: taskId, author: "user", content, kind: "comment",
    created_at: `2026-07-02T10:${String(commentSeq % 60).padStart(2, "0")}:00.000Z`, ...over,
  });
}

/** The echo of the queue context carries the wall clock of each side. */
const clockless = (s: string) => s.replace(/"now":"[^"]+"/g, '"now":""');

export async function bench(seed: (db: Database) => void) {
  await install();
  const { createTaskService } = await import("../../../server/services/tasks");
  const { registerReviewSignals } = await import("../../../server/services/tasks/review-signals");
  const rust = startRust();
  return {
    stop() {
      rust.stop();
      for (const undo of restore.splice(0).reverse()) undo();
    },
    /** A fresh pair of databases for one scenario; `seeded` replaces the common one. */
    open(opts: Answers = {}, extra?: (db: Database) => void, seeded?: Database) {
      const db = seeded ?? seedDb();
      commentSeq = 0;
      if (!seeded) seed(db);
      extra?.(db);
      const pair = twins(db);
      registerReviewSignals(pair.bun, {
        sessionLive: (key) => !!opts.liveSessions?.includes(key),
        checksQueued: (c) => !!opts.queuedChecks?.includes(c.id),
        landFell: (c) => !!opts.fallenLands?.includes(c.id),
        mainRed: (projectId) => !!opts.redMains?.includes(projectId),
      });
      let ids = 0;
      let now = NOW;
      let svc: TaskService | null = null;
      const service = () => (svc ??= createTaskService(pair.bun, {
        now: () => now,
        uuid: () => `id-${++ids}`,
        repoRootFor: () => ((answers as { branch?: string }).branch ? "/repo" : null),
        branchAheadOf: async () => (answers as { branch?: string }).branch ?? null,
      }));
      return {
        pair,
        at(time: string) {
          now = time;
        },
        /** Runs `fn` on both sides and compares the answer (key order too) and the side calls. */
        async same(fn: string, args: Record<string, unknown>, run: (s: TaskService) => unknown) {
          answers = opts;
          calls = [];
          const bun = outcomeOf(() => run(service()));
          // A constraint of the database carries SQLite's own code in Bun.
          if (bun.err?.code.startsWith("SQLITE_")) bun.err.code = "database";
          const got = await rust.ask({ fn, args, db: pair.rustPath, now, answers: opts as Record<string, unknown> });
          const { calls: rustCalls = [], ...outcome } = got;
          expect(clockless(JSON.stringify(outcome))).toBe(clockless(JSON.stringify(bun)));
          expect(rustCalls).toEqual(calls);
          return bun;
        },
        sameRows() {
          const bun = pair.dump("bun");
          const rustRows = pair.dump("rust");
          expect(rustRows).toEqual(bun);
        },
        close: () => pair.close(),
      };
    },
  };
}
