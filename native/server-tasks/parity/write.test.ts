/**
 * Parity of creating, duplicating, editing cards: `server/services/tasks.ts`
 * (writes), `card-dedupe.ts`, `board-actions.ts`, `board-alias.ts` and
 * `task-timer-reads.ts` against their Rust translation, on the same seeded
 * database: answers, refusals, written rows and side calls.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskService } from "../../../server/services/tasks";
import { bench, card, comment, insert, PID, seedDb, NOW } from "./query-bench";
import { outcomeOf, startRust, twins } from "./harness";

const S = "../../../server/";
let calls: unknown[] = [];
let projectPaths: string[] = [];
let gate: Record<string, unknown> = {};
const restore: Array<() => void> = [];

async function stub(path: string, replace: Record<string, unknown>) {
  const real = { ...(await import(path)) } as Record<string, unknown>;
  mock.module(path, () => ({ ...real, ...replace }));
  restore.push(() => mock.module(path, () => real));
}

let base: Awaited<ReturnType<typeof bench>>;
let rust: ReturnType<typeof startRust>;

beforeAll(async () => {
  // The stubs of the modules of other cards that the reads go through.
  base = await bench(() => {});
  await stub(`${S}services/review-checks`, {
    parseReviewChecks: (raw: string | null) => (raw ? [{ name: "raw", cmd: raw }] : []),
    serializeReviewChecks: (checks: unknown[]) => (checks.length ? JSON.stringify(checks) : null),
  });
  await stub(`${S}lib/tab-resolver`, { knownProjectPaths: () => projectPaths });
  await stub(`${S}services/land-gate`, {
    gateThenLoadBeforeLand: async (deps: { json: (b: unknown, s?: number) => unknown }, projectId: string, taskId: string, force: unknown) => {
      calls.push(["gateLand", projectId, taskId, force ?? null]);
      const answer = gate as { response?: { status: number; body: unknown } };
      return answer.response ? { response: deps.json(answer.response.body, answer.response.status) } : gate;
    },
  });
  rust = startRust();
});

afterAll(() => {
  rust?.stop();
  base?.stop();
  for (const undo of restore.splice(0).reverse()) undo();
});

type Row = Record<string, string | number | null>;

function seeded(seed: (db: Database) => void): Database {
  const db = seedDb();
  db.run("CREATE TABLE IF NOT EXISTS board_aliases (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL, old_path TEXT, created_at INTEGER)");
  // One row, as on an install: the board's auto-dispatch switch is a column of it.
  if (!db.query("SELECT 1 FROM app_settings").get()) db.run("INSERT INTO app_settings DEFAULT VALUES");
  seed(db);
  return db;
}

async function open(seed: (db: Database) => void = () => {}, answers: Record<string, unknown> = {}) {
  const { createTaskService } = await import("../../../server/services/tasks");
  const pair = twins(seeded(seed));
  let ids = 0;
  const checksPassed = (task: { id: string }) => calls.push(["onChecksPass", task.id]);
  let service: TaskService | null = null;
  const svc = () => (service ??= createTaskService(pair.bun, { now: () => NOW, uuid: () => `id-${++ids}`, onChecksPass: checksPassed }));
  return {
    pair,
    async same(fn: string, args: Record<string, unknown>, run: (s: TaskService) => unknown) {
      calls = [];
      const bun = outcomeOf(() => run(svc()));
      const { calls: rustCalls = [], ...outcome } = await rust.ask({ fn: `write.${fn}`, args, db: pair.rustPath, now: NOW, answers });
      expect(JSON.stringify(outcome)).toBe(JSON.stringify(bun));
      expect(rustCalls).toEqual(calls);
      return bun as { ok?: any; err?: { code: string; message: string } };
    },
    sameRows(mask: string[] = []) {
      const clean = (dump: Record<string, unknown[]>) => {
        for (const table of mask) delete dump[table];
        return dump;
      };
      expect(clean(pair.dump("rust"))).toEqual(clean(pair.dump("bun")));
    },
    close: () => pair.close(),
  };
}

const create = (w: Awaited<ReturnType<typeof open>>, input: Record<string, unknown>) => w.same("create", input, (s) => s.create(input as never));

const board = (db: Database) => {
  card(db, "root", { status: "todo", kanban_order: 3, project_id: PID });
  card(db, "kid", { parent_task_id: "root", status: "backlog" });
  card(db, "kid2", { parent_task_id: "root", status: "done" });
  card(db, "grand", { parent_task_id: "kid", status: "todo" });
  card(db, "closed", { status: "done" });
  card(db, "gone", { archived: 1 });
  card(db, "blocked", { blocked_by_task_id: "root" });
};

describe("create", () => {
  test("refusals", async () => {
    const w = await open(board);
    for (const input of [
      { projectId: PID, text: "   " },
      { projectId: "", text: "x" },
      { projectId: " Undefined ", text: "x" },
      { projectId: PID, text: "x", status: "nope" },
      { projectId: PID, text: "x", status: "done" },
      { projectId: PID, text: "x", parentTaskId: "nope" },
      { projectId: PID, text: "x", parentTaskId: "closed" },
      { projectId: PID, text: "x", parentTaskId: "gone" },
      { projectId: "other-1", text: "x", parentTaskId: "root" },
      { projectId: PID, text: "x", blockedByTaskId: "nope" },
      { projectId: PID, text: "x", blockedByTaskId: "gone" },
      { projectId: PID, text: "x", stage: "nowhere" },
      { projectId: PID, text: "x", status: "todo", stage: "review" },
    ]) {
      expect((await create(w, input)).err).toBeDefined();
    }
    w.sameRows();
    w.close();
  });

  test("a plain card, every field, a subtask, an agent's gaps", async () => {
    const w = await open((db) => {
      board(db);
      insert(db, "board_settings", { project_id: PID, dispatch_machine_id: "mac-2" });
      insert(db, "topics", { id: "t1" });
      insert(db, "topics", { id: "t2" });
      insert(db, "machines", { id: "mac-2" });
      insert(db, "machines", { id: "m9" });
    });
    await create(w, { projectId: PID, text: "  A plain card  " });
    await create(w, {
      projectId: PID, text: "all of it", description: "body", status: "review", priority: 1, assignedTo: "someone", chatId: "chat",
      planFirst: true, requires: ["gpu"], model: "claude-x", topicsRouting: false, machineId: null, stayLocal: true,
      stayLocalReason: "  needs the screen ", baseBranch: " main ", blockedByTaskId: "root", reuseBlockerContext: true,
      createdByTopicId: "t1", createdBy: " agent:builder ", createdSource: "  message:42 ", originTopicId: " t2 ", channelTopicId: " ",
      bar: " green tests ", humanAsk: " ok? ", humanAskClass: " Visual ", autoMergeIntent: "yes", agentId: " a1 ", fingerprint: ` ${"f".repeat(250)} `,
    });
    await create(w, { projectId: PID, text: "gaps", createdBy: "agent:x" });
    await create(w, { projectId: "_none", text: "no folder", createdBy: "agent:x", description: "d", bar: "b", createdSource: "reminder:1" });
    await create(w, { projectId: PID, text: "a step", parentTaskId: "root", stage: "nowhere", status: "todo", createdBy: "nobody special" });
    await create(w, { projectId: PID, text: "solo mac, no reason", stayLocal: true, machineId: "m9", topicsRouting: true, autoMergeIntent: "board" });
    w.sameRows();
    w.close();
  });

  test("the same idempotency key answers the card already there", async () => {
    const w = await open(board);
    const first = await create(w, { projectId: PID, text: "from a todo list", idempotencyKey: "claude-1" });
    const second = await create(w, { projectId: PID, text: "another title", idempotencyKey: "claude-1" });
    expect(second.ok.id).toBe(first.ok.id);
    w.sameRows();
    w.close();
  });
});

describe("archive, detach, restore, move", () => {
  test("archive and its refusals", async () => {
    const w = await open(board);
    for (const [taskId, projectId] of [["nope", undefined], ["root", "other"], ["root", undefined]] as const) {
      await w.same("assertArchivable", { taskId, projectId }, (s) => s.assertArchivable({ taskId, projectId }));
      await w.same("assertArchivable", { taskId, projectId, detachingOpenChildren: true }, (s) =>
        s.assertArchivable({ taskId, projectId, detachingOpenChildren: true }),
      );
    }
    for (const args of [{ taskId: "root" }, { taskId: "nope" }, { taskId: "root", projectId: "other" }, { taskId: "root", excludeDependentIds: ["blocked"] }, { taskId: "closed" }]) {
      await w.same("archive", args, (s) => s.archive(args));
    }
    w.sameRows();
    await w.same("restore", { taskId: "grand" }, (s) => s.restore({ taskId: "grand" }));
    await w.same("restore", { taskId: "nope" }, (s) => s.restore({ taskId: "nope" }));
    await w.same("restore", { taskId: "gone", projectId: "other" }, (s) => s.restore({ taskId: "gone", projectId: "other" }));
    w.sameRows();
    w.close();
  });

  // The last moving step leaves: the parent asks about the parked ones (a status change).
  test("archiving a step whose siblings are parked", async () => {
    let asked = 0;
    for (const parent of ["todo", "in_progress", "review"] as const) {
      const w = await open((db) => {
        card(db, "parent", { status: parent });
        card(db, "parked", { parent_task_id: "parent", status: "backlog" });
        card(db, "moving", { parent_task_id: "parent", status: "todo" });
      });
      await w.same("archive", { taskId: "moving" }, (s) => s.archive({ taskId: "moving" }));
      w.sameRows();
      asked += (w.pair.dump("rust").task_comments ?? []).length;
      w.close();
    }
    // Not vacuous: at least one parent was really asked.
    expect(asked).toBeGreaterThan(0);
  });

  test("detach the open children", async () => {
    const w = await open(board);
    await w.same("detachOpenChildren", { taskId: "nope" }, (s) => s.detachOpenChildren({ taskId: "nope" }));
    await w.same("detachOpenChildren", { taskId: "root" }, (s) => s.detachOpenChildren({ taskId: "root" }));
    w.sameRows();
    w.close();
  });

  test("move to another board", async () => {
    const w = await open((db) => {
      board(db);
      insert(db, "projects", { id: "other-1", path: "/tmp/other" });
      insert(db, "topics", { id: "tp", project_path: "/tmp/this" });
      card(db, "live", { assigned_topic_id: "tp", status: "in_progress" });
      card(db, "working", { dispatch_state: "working" });
      card(db, "queued", { dispatch_state: "queued" });
      card(db, "settled", { assigned_topic_id: "tp", status: "review" });
      card(db, "there", { project_id: "other-1", kanban_order: 7 });
    });
    for (const [taskId, toProjectId, projectId] of [
      ["nope", "other-1"], ["root", "  "], ["root", PID], ["kid", "other-1"], ["live", "other-1"], ["working", "other-1"],
      ["root", "other-1", "wrong"], ["queued", "other-1"], ["settled", " other-1 "], ["root", "other-1"],
    ] as Array<[string, string, string?]>) {
      await w.same("moveToProject", { taskId, toProjectId, projectId }, (s) => s.moveToProject({ taskId, toProjectId, projectId }));
    }
    w.sameRows();
    w.close();
  });
});

describe("probe, checks, labels", () => {
  test("url probe", async () => {
    const w = await open(board);
    for (const taskId of ["root", "nope"]) {
      const args = { taskId, status: "dead" as const, checkedAt: "2026-07-09T09:00:00.000Z" };
      await w.same("setUrlProbeStatus", args, (s) => s.setUrlProbeStatus(args));
    }
    w.sameRows();
    w.close();
  });

  test("record, clear and sweep checks", async () => {
    const w = await open(board);
    const run = { name: "t", cmd: "bun test", ok: true, code: 0, ms: 12, timedOut: false, tail: "" };
    for (const args of [
      { taskId: "nope", state: "pass" },
      { taskId: "root", state: "running", commit: "abc", runs: [run], progress: { done: 1, total: 2 }, ci: { prUrl: "u" } },
      { taskId: "kid", state: "running", progress: { done: 0, total: 1 } },
      { taskId: "closed", state: "running" },
      { taskId: "blocked", state: "fail", commit: "def", runs: [] },
      { taskId: "grand", state: "pass", commit: "def", runs: [run] },
      { taskId: "grand", state: null },
    ] as any[]) {
      await w.same("recordChecks", args, (s) => s.recordChecks(args));
    }
    w.sameRows();
    for (const taskId of ["grand", "blocked", "blocked", "nope"]) await w.same("clearChecksCommit", { taskId }, (s) => s.clearChecksCommit(taskId));
    await w.same("clearStaleChecksRuns", { live: ["kid"] }, (s) => s.clearStaleChecksRuns((id) => id === "kid"));
    await w.same("clearStaleChecksRuns", {}, (s) => s.clearStaleChecksRuns());
    await w.same("clearStaleChecksRuns", {}, (s) => s.clearStaleChecksRuns());
    w.sameRows();
    w.close();
  });

  test("labels set by hand", async () => {
    const w = await open(board);
    const set = (taskId: string, labels: string[], actor: "human" | "agent", source: "human" | "agent", projectId?: string) =>
      w.same("setLabels", { taskId, labels, actor, source, projectId }, (s) => s.setLabels({ taskId, labels, actor, source, projectId }));
    await set("nope", [], "human", "human");
    await set("root", ["bugfix"], "human", "human", "wrong");
    await set("root", ["visibile", "bugfix", "bugfix", "junk", "decisione"], "human", "human");
    await set("root", ["bugfix"], "agent", "agent");
    await set("root", ["decisione", "invisibile"], "agent", "agent");
    await set("root", ["decisione", "chore"], "agent", "agent");
    w.sameRows();
    w.close();
  });

  test("labels derived from the diff", async () => {
    const w = await open((db) => {
      board(db);
      insert(db, "task_labels", { task_id: "kid", label: "visibile", source: "human", created_at: NOW });
    });
    const derive = (taskId: string, files: Array<{ path: string; added: boolean }>) =>
      w.same("deriveLabelsFromDiff", { taskId, files }, (s) => s.deriveLabelsFromDiff({ taskId, files }));
    await derive("nope", []);
    await derive("root", [{ path: "client/src/App.tsx", added: false }]);
    await derive("root", [{ path: "client/src/App.tsx", added: false }]);
    await derive("root", [{ path: "server/x.ts", added: true }]);
    await derive("root", [{ path: "docs/a.md", added: true }]);
    await derive("kid", [{ path: "tests/a.test.ts", added: true }]);
    await derive("blocked", []);
    w.sameRows();
    w.close();
  });
});

describe("board settings", () => {
  test("refusals, clamps and every column", async () => {
    const w = await open();
    const patches: Array<[string, Record<string, unknown>]> = [
      ["", {}],
      [PID, { dispatchEffort: "huge" }],
      [PID, { dispatchEffort: null }],
      [PID, { dispatchMcp: "other" }],
      [PID, {}],
      [PID, {
        autoDispatch: true, dispatchEffort: "high", dispatchUseWorktree: false, delegateSightOk: true, dispatchAutoMerge: 1,
        deployCommand: "  make deploy ", dispatchTimeoutMin: 500.7, dispatchIdleMin: "4", dispatchMcp: "inherit", dispatchModel: "claude-x",
        dispatchTopicsRouting: false, dispatchMachineId: " m1 ", dispatchOverflow: false, dispatchStayLocal: true, dispatchPlacement: "mac_first",
        dispatchFallbackOrder: ["a", "b"], dispatchClientBoard: true, backlogTriage: true, language: "it", dispatchFanOut: 99,
        dispatchPaused: true, nightMode: true, nightModeUntil: " 07:00 ", dispatchRetryCap: 0, dispatchRetryBackoffS: 5.5,
        reviewChecks: [{ name: "t", cmd: "bun test" }], kickoffRules: `  ${"r".repeat(8100)} `,
      }],
      [PID, {
        autoDispatch: false, dispatchModel: "auto", dispatchTopicsRouting: null, dispatchMachineId: null, dispatchPlacement: "cloud_first",
        dispatchFallbackOrder: [], language: "inherit", nightMode: false, nightModeUntil: null, reviewChecks: [], kickoffRules: null,
        deployCommand: null, dispatchFanOut: 2.9,
      }],
      ["*", { dispatchModel: "claude-global" }],
    ];
    for (const [projectId, patch] of patches) {
      await w.same("updateBoardSettings", { projectId, patch }, (s) => s.updateBoardSettings(projectId, patch as never));
    }
    w.sameRows();
    w.close();
  });
});

/** The service the dedupe and the board actions see: `update` only records. */
function recorded(s: TaskService) {
  const updates: unknown[] = [];
  const svc = {
    get: (id: string, opts?: { projectId?: string }) => s.get(id, opts),
    findOpenTwin: (a: never) => s.findOpenTwin(a),
    findClosedTwin: (a: never) => s.findClosedTwin(a),
    findDuplicates: (a: never) => s.findDuplicates(a),
    addComment: (a: never) => s.addComment(a),
    update: (a: { taskId: string; by: string; patch: Record<string, unknown> }) => {
      updates.push({ taskId: a.taskId, by: a.by, patch: a.patch });
      return s.get(a.taskId)!.task;
    },
    resolveParkedChildren: (a: { taskId: string; decision: string; by: string }) => {
      calls.push(["resolveParkedChildren", a.taskId, a.decision, a.by]);
      return (resolved ?? null) as never;
    },
  };
  return { svc: svc as never, updates };
}
let resolved: unknown = null;

const twinsBoard = (db: Database) => {
  card(db, "open", { text: "Fix the login button on the settings page", status: "todo" });
  card(db, "ci", { text: "main is red again", fingerprint: `main-ci:${PID}`, status: "done", completed_at: "2026-07-08T10:00:00.000Z", updated_at: "2026-07-08T10:00:00.000Z" });
  card(db, "old", { text: "Nightly disk report", fingerprint: "disk", status: "done", completed_at: "2026-01-01T10:00:00.000Z", updated_at: "2026-01-01T10:00:00.000Z" });
  card(db, "num", { text: "Release the version 12 of the desktop application now", status: "todo" });
  card(db, "other", { text: "Something else entirely", status: "todo" });
  comment(db, "ci", "Ricomparso (2° volta): red", { author: "system", kind: "service" });
};

describe("duplicates", () => {
  test("a repeated request joins the open card", async () => {
    const w = await open(twinsBoard);
    const absorb = (req: Record<string, unknown>, allowDuplicate = false) =>
      w.same("absorbRepeatedRequest", { req, allowDuplicate }, (s) => {
        const { svc, updates } = recorded(s);
        const { absorbRepeatedRequest } = require(`${S}services/card-dedupe`);
        return { result: absorbRepeatedRequest(svc, req, { allowDuplicate }), updates };
      });
    const same = { projectId: PID, text: "Fix the login button on the settings page", by: "agent:a", description: "d".repeat(1600) };
    await absorb(same);
    await absorb(same);
    await absorb({ ...same, blockedByTaskId: "other", description: null });
    await absorb(same, true);
    await absorb({ projectId: PID, text: "   ", by: "agent:a" });
    await absorb({ projectId: PID, text: "", idempotencyKey: "missing", by: "agent:a" });
    await absorb({ projectId: PID, text: "Fix login button in settings page", by: "agent:a" });
    await absorb({ projectId: PID, text: "Write the onboarding guide", by: "agent:a" });
    w.sameRows();
    w.close();
  });

  test("the gate of an automated card", async () => {
    const w = await open(twinsBoard);
    const gateCard = (req: Record<string, unknown>, env: { gate?: string; windowDays?: string } = {}) =>
      w.same("gateAutomationCard", { req, nowMs: Date.parse(NOW), gate: env.gate ?? "", windowDays: env.windowDays ?? "" }, (s) => {
        const { svc, updates } = recorded(s);
        process.env.TOPICS_AUTOMATION_GATE = env.gate ?? "";
        process.env.TOPICS_RECURRENCE_WINDOW_DAYS = env.windowDays ?? "";
        try {
          const { gateAutomationCard } = require(`${S}services/card-dedupe`);
          return { result: gateAutomationCard(svc, req, Date.parse(NOW)), updates };
        } finally {
          delete process.env.TOPICS_AUTOMATION_GATE;
          delete process.env.TOPICS_RECURRENCE_WINDOW_DAYS;
        }
      });
    const req = (over: Record<string, unknown>) => ({ projectId: PID, createdBy: "agent:a", text: "A brand new thing to do", ...over });
    await gateCard(req({ createdBy: "human" }));
    await gateCard(req({ createdBy: "" }));
    await gateCard(req({}), { gate: " OFF " });
    await gateCard(req({}));
    await gateCard(req({}), { gate: "warn" });
    await gateCard(req({ enforce: false }));
    await gateCard(req({ source: "message:1" }));
    await gateCard(req({ kind: "product" }));
    await gateCard(req({ blocks: "other" }));
    await gateCard(req({ blocks: "nope" }));
    await gateCard(req({ blocks: "nope" }), { gate: "warn" });
    await gateCard(req({ text: "Release the version 12 of the desktop application now please" }));
    await gateCard(req({ text: "Release the version 13 of the desktop application now please" }));
    await gateCard(req({ text: "Fix the login button on the settings page", description: "again" }));
    await gateCard(req({ text: "The main build is broken", description: "red run" }));
    await gateCard(req({ text: "The main build is broken", allowDuplicate: true }), { windowDays: "0" });
    await gateCard(req({ text: "Nightly disk report", createdBy: "cron:disk", fingerprint: "disk" }));
    await gateCard(req({ text: "Nightly disk report", createdBy: "cron:disk", fingerprint: "disk" }), { windowDays: "400" });
    w.sameRows();
    w.close();
  });

  test("note and wire the blocker", async () => {
    const w = await open(board);
    for (const [blockedId, blockerId] of [["kid", "closed"], ["blocked", "closed"], ["closed", "closed"]]) {
      const args = { blockedId: blockedId!, blockerId: blockerId!, projectId: PID, by: "agent:a" };
      await w.same("noteAndWireBlocker", args, (s) => {
        const { svc, updates } = recorded(s);
        const { noteAndWireBlocker } = require(`${S}services/card-dedupe`);
        return { result: noteAndWireBlocker(svc, args), updates };
      });
    }
    w.sameRows();
    w.close();
  });
});

describe("board actions", () => {
  const labels = require("../../../shared/board");

  async function intercept(text: string | null, opts: { force?: boolean; answers?: Record<string, unknown> } = {}) {
    const answers = opts.answers ?? {};
    resolved = answers.resolved ?? null;
    gate = (answers.gate as Record<string, unknown>) ?? {};
    const w = await open(board, answers);
    const args = { by: "owner", projectId: PID, taskId: "root", text, force: opts.force ?? null };
    calls = [];
    const { createTaskService } = await import("../../../server/services/tasks");
    const { interceptBoardAction } = await import("../../../server/services/board-actions");
    const { svc, updates } = recorded(createTaskService(w.pair.bun, { now: () => NOW }));
    const reply = await interceptBoardAction(
      {
        svc,
        by: "owner",
        dispatcher: { onEnterTodo: (p: string, t: string) => calls.push(["onEnterTodo", p, t]) },
        broadcast: (frame: unknown) => calls.push(["broadcast", frame]),
        enqueueLand: (p: string, t: string, o: { force: boolean; signer: string }) => {
          calls.push(["enqueueLand", p, t, o.force, o.signer]);
          return { position: 1 };
        },
        json: (body: unknown, status = 200) => ({ status, body }) as never,
        teardownTaskBrowserState: (id: string) => {
          calls.push(["teardown", id]);
          return { taskIds: [id] };
        },
        stopCardProcesses: (id: string) => void calls.push(["stopProcesses", id]),
      } as never,
      { projectId: PID, taskId: "root" },
      text,
      { force: opts.force },
    );
    const bunCalls = calls;
    const got = await rust.ask({ fn: "write.interceptBoardAction", args, db: w.pair.rustPath, now: NOW, answers });
    expect(got.err).toBeUndefined();
    expect(JSON.stringify(got.ok)).toBe(JSON.stringify({ result: reply ?? null, updates }));
    expect(got.calls).toEqual(JSON.parse(JSON.stringify(bunCalls)));
    w.close();
  }

  // No stub on either side: the reply to a parked question reaches the status change itself.
  test("the parked question answered by the real service", async () => {
    const { createTaskService } = await import("../../../server/services/tasks");
    const { interceptBoardAction } = await import("../../../server/services/board-actions");
    for (const label of [labels.REQUEUE_PARKED_LABEL, labels.PROMOTE_PARKED_LABEL]) {
      const w = await open((db) => {
        card(db, "root", { status: "review" });
        card(db, "kid", { status: "backlog", parent_task_id: "root" });
      });
      calls = [];
      let n = 0;
      const reply = await interceptBoardAction(
        {
          svc: createTaskService(w.pair.bun, { now: () => NOW, uuid: () => `id-${++n}` }),
          by: "owner",
          dispatcher: { onEnterTodo: () => {} },
          broadcast: () => {},
          json: (body: unknown, status = 200) => ({ status, body }) as never,
        } as never,
        { projectId: PID, taskId: "root" },
        label,
        {},
      );
      const args = { by: "owner", projectId: PID, taskId: "root", text: label, force: null };
      const got = await rust.ask({ fn: "write.interceptBoardActionLive", args, db: w.pair.rustPath, now: NOW });
      expect(got.err).toBeUndefined();
      expect((reply as unknown as { status: number }).status).toBe(200);
      expect(got.ok).toEqual(JSON.parse(JSON.stringify(reply)));
      w.sameRows();
      w.close();
    }
  });

  const task = (id: string, status: string) => ({ id, status });

  test("every reserved reply, and what is not one", async () => {
    await intercept("just a sentence");
    await intercept(null);
    await intercept(labels.TAKE_OVER_PARKED_LABEL);
    for (const label of [labels.REQUEUE_PARKED_LABEL, labels.PROMOTE_PARKED_LABEL, labels.ARCHIVE_PARKED_LABEL]) {
      await intercept(label);
      await intercept(label, { answers: { resolved: { task: task("root", "todo"), children: [task("kid", "todo"), task("x", "done")] } } });
    }
    await intercept(labels.LAND_ACTION_LABEL, { answers: { gate: { task: task("root", "review"), force: false } } });
    await intercept(labels.LAND_ACTION_LABEL, { force: true, answers: { gate: { task: task("root", "review"), force: true, warning: "careful" } } });
    await intercept(labels.LAND_ACTION_LABEL, { answers: { gate: { response: { status: 409, body: { error: "not yet" } } } } });
  });
});

describe("board aliases and the timers' reads", () => {
  let dir: string;
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "alias-")));
    mkdirSync(join(dir, "work", "real"), { recursive: true });
    symlinkSync(join(dir, "work", "real"), join(dir, "work", "link"));
    symlinkSync(join(dir, "work", "real"), join(dir, "old-link"));
    projectPaths = [join(dir, "work", "link") + "/", join(dir, "work", "real"), "  "];
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("learn, resolve and move", async () => {
    const { projectIdForPath } = await import("../../../shared/board");
    const alias = await import("../../../server/lib/board-alias");
    const old = projectIdForPath(join(dir, "old-link"));
    const linked = projectIdForPath(join(dir, "work", "link"));
    const real = projectIdForPath(join(dir, "work", "real"));
    const home = process.env.HOME ?? "";
    const w = await open((db) => {
      card(db, "a", { project_id: linked });
      card(db, "b", { project_id: real });
    }, { projectPaths });
    for (const projectId of ["", "_none", "*", "unknown-1", old, linked, real, "other"]) {
      await w.same("resolveBoardAlias", { projectId, home }, () => (alias.resetBoardAliasScan(), alias.resolveBoardAlias(w.pair.bun, projectId)));
    }
    for (const path of ["/api/other", `/api/boards/${old}/tasks/x`, `/api/boards/${real}`, "/api/boards/%E0%A4%A/x", "/api/boards/a%20b/x", "/api/boards/"]) {
      await w.same("resolveBoardPath", { path, home }, () => (alias.resetBoardAliasScan(), alias.resolveBoardPath(w.pair.bun, path)));
    }
    await w.same("syncBoardAliases", { home }, () => alias.syncBoardAliases(w.pair.bun));
    for (const path of [join(dir, "work", "link"), "~/nowhere/", "/nowhere//"]) {
      await w.same("canonicalBoardIdForPath", { path, home }, () => alias.canonicalBoardIdForPath(path));
    }
    // `created_at` is the wall clock of each side.
    for (const side of [w.pair.dump("bun"), w.pair.dump("rust")]) for (const r of side.board_aliases as Row[]) delete r.created_at;
    const noClock = (d: Record<string, unknown[]>) => ({ ...d, board_aliases: (d.board_aliases as Row[]).map(({ created_at, ...r }) => r).sort((x, y) => String(x.old_id).localeCompare(String(y.old_id))) });
    expect(noClock(w.pair.dump("rust"))).toEqual(noClock(w.pair.dump("bun")));
    w.close();
  });

  test("the SQL is Bun's", async () => {
    const ts = await import("../../../server/lib/task-timer-reads");
    const flat = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, String(v).replace(/\s+/g, " ")]).sort());
    const got = await rust.ask({ fn: "write.timerSql", args: {} });
    expect(flat(got.ok as Record<string, unknown>)).toEqual(flat(ts as never));
  });
});
