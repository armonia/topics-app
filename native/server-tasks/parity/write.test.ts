/**
 * @covers RUSTSRV-05
 * Creating, duplicating, editing cards (`service/write.rs`, the dedupe, the board
 * actions, the board aliases and the timers' reads): Rust held to what Bun
 * answered on the same seeded database (answers, refusals, written rows and side
 * calls, recorded in `write.cases.json`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectIdForPath } from "../../../shared/board";
import * as labels from "../../../shared/board";
import { recordedCases } from "../../recorded";
import { answered, card, comment, insert, PID, seedDb, NOW } from "./query-bench";
import { rowChanges, sharedWithBun, snapshot, startRust, twins } from "./harness";

let projectPaths: string[] = [];
let rust: ReturnType<typeof startRust>;
beforeAll(() => { rust = startRust(); });
afterAll(() => rust?.stop());

type Row = Record<string, string | number | null>;

function seeded(seed: (db: Database) => void): Database {
  const db = seedDb();
  db.run("CREATE TABLE IF NOT EXISTS board_aliases (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL, old_path TEXT, created_at INTEGER)");
  // One row, as on an install: the board's auto-dispatch switch is a column of it.
  if (!db.query("SELECT 1 FROM app_settings").get()) db.run("INSERT INTO app_settings DEFAULT VALUES");
  seed(db);
  return db;
}

/** Folders born at run time and the board ids derived from them: recorded by name. */
const places: Record<string, string> = {};
const hidden = <T>(value: T): T => JSON.parse(Object.entries(places).sort((a, b) => b[1].length - a[1].length)
  .reduce((text, [name, place]) => text.replaceAll(place, `{{${name}}}`), JSON.stringify(value ?? null))) as T;
const cases = recordedCases(import.meta.path);

async function open(seed: (db: Database) => void = () => {}, answers: Record<string, unknown> = {}) {
  const pair = twins(seeded(seed));
  const before = snapshot(pair.rustPath);
  return {
    pair,
    before,
    async same(fn: string, args: Record<string, unknown>) {
      const want = cases.take(`${fn} ${Bun.hash(JSON.stringify(hidden(args))).toString(36)}`);
      const { calls = [], ...outcome } = sharedWithBun(await rust.ask({ fn: `write.${fn}`, args, db: pair.rustPath, now: NOW, answers }));
      expect(answered(hidden(outcome), hidden(calls)), `${fn} ${JSON.stringify(args)}: ${JSON.stringify(outcome)}`).toEqual(want);
      return outcome as { ok?: any; err?: { code: string; message: string } };
    },
    sameRows() {
      expect(rowChanges(pair.rustPath, before, [], hidden)).toEqual(cases.take("rows"));
    },
    close: () => pair.close(),
  };
}

const create = (w: Awaited<ReturnType<typeof open>>, input: Record<string, unknown>) => w.same("create", input);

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
      await w.same("assertArchivable", { taskId, projectId });
      await w.same("assertArchivable", { taskId, projectId, detachingOpenChildren: true }
      );
    }
    for (const args of [{ taskId: "root" }, { taskId: "nope" }, { taskId: "root", projectId: "other" }, { taskId: "root", excludeDependentIds: ["blocked"] }, { taskId: "closed" }]) {
      await w.same("archive", args);
    }
    w.sameRows();
    await w.same("restore", { taskId: "grand" });
    await w.same("restore", { taskId: "nope" });
    await w.same("restore", { taskId: "gone", projectId: "other" });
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
      await w.same("archive", { taskId: "moving" });
      w.sameRows();
      asked += (w.pair.dump("rust").task_comments ?? []).length;
      w.close();
    }
    // Not vacuous: at least one parent was really asked.
    expect(asked).toBeGreaterThan(0);
  });

  test("detach the open children", async () => {
    const w = await open(board);
    await w.same("detachOpenChildren", { taskId: "nope" });
    await w.same("detachOpenChildren", { taskId: "root" });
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
      await w.same("moveToProject", { taskId, toProjectId, projectId });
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
      await w.same("setUrlProbeStatus", args);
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
      await w.same("recordChecks", args);
    }
    w.sameRows();
    for (const taskId of ["grand", "blocked", "blocked", "nope"]) await w.same("clearChecksCommit", { taskId });
    await w.same("clearStaleChecksRuns", { live: ["kid"] });
    await w.same("clearStaleChecksRuns", {});
    await w.same("clearStaleChecksRuns", {});
    w.sameRows();
    w.close();
  });

  test("labels set by hand", async () => {
    const w = await open(board);
    const set = (taskId: string, labels: string[], actor: "human" | "agent", source: "human" | "agent", projectId?: string) =>
      w.same("setLabels", { taskId, labels, actor, source, projectId });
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
      w.same("deriveLabelsFromDiff", { taskId, files });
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
    const w = await open((db) => insert(db, "machines", { id: "m1" }));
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
      await w.same("updateBoardSettings", { projectId, patch });
    }
    w.sameRows();
    w.close();
  });
});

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
      w.same("absorbRepeatedRequest", { req, allowDuplicate });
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
      w.same("gateAutomationCard", { req, nowMs: Date.parse(NOW), gate: env.gate ?? "", windowDays: env.windowDays ?? "" });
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
      await w.same("noteAndWireBlocker", args);
    }
    w.sameRows();
    w.close();
  });
});

describe("board actions", () => {
  async function intercept(text: string | null, opts: { force?: boolean; answers?: Record<string, unknown> } = {}) {
    const answers = opts.answers ?? {};
    const w = await open(board, answers);
    const args = { by: "owner", projectId: PID, taskId: "root", text, force: opts.force ?? null };
    const want = cases.take(`intercept ${Bun.hash(JSON.stringify([text, opts])).toString(36)}`);
    const got = await rust.ask({ fn: "write.interceptBoardAction", args, db: w.pair.rustPath, now: NOW, answers });
    expect(got.err).toBeUndefined();
    expect(JSON.stringify(sharedWithBun(got.ok))).toBe(want.said);
    expect(sharedWithBun(got.calls)).toEqual(want.calls);
    w.close();
  }

  // Rust's real service: the reply to a parked question reaches the status change itself.
  test("the parked question answered by the real service", async () => {
    for (const label of [labels.REQUEUE_PARKED_LABEL, labels.PROMOTE_PARKED_LABEL]) {
      const w = await open((db) => {
        card(db, "root", { status: "review" });
        card(db, "kid", { status: "backlog", parent_task_id: "root" });
      });
      const args = { by: "owner", projectId: PID, taskId: "root", text: label, force: null };
      const got = await rust.ask({ fn: "write.interceptBoardActionLive", args, db: w.pair.rustPath, now: NOW });
      expect(got.err).toBeUndefined();
      const want = cases.take(`parked ${label}`);
      expect(want.status).toBe(200);
      expect(sharedWithBun(got.ok)).toEqual(want);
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
    const old = projectIdForPath(join(dir, "old-link"));
    const linked = projectIdForPath(join(dir, "work", "link"));
    const real = projectIdForPath(join(dir, "work", "real"));
    // A home of this run: `~` must not follow the HOME of the machine into the ids.
    const home = join(dir, "home");
    const away = projectIdForPath(join(home, "nowhere"));
    Object.assign(places, { dir, old, linked, real, slashed: projectIdForPath(join(dir, "work", "link") + "/"), home, away });
    const w = await open((db) => {
      card(db, "a", { project_id: linked });
      card(db, "b", { project_id: real });
    }, { projectPaths });
    for (const projectId of ["", "_none", "*", "unknown-1", old, linked, real, "other"]) {
      await w.same("resolveBoardAlias", { projectId, home });
    }
    for (const path of ["/api/other", `/api/boards/${old}/tasks/x`, `/api/boards/${real}`, "/api/boards/%E0%A4%A/x", "/api/boards/a%20b/x", "/api/boards/"]) {
      await w.same("resolveBoardPath", { path, home });
    }
    await w.same("syncBoardAliases", { home });
    for (const path of [join(dir, "work", "link"), "~/nowhere/", "/nowhere//"]) {
      await w.same("canonicalBoardIdForPath", { path, home });
    }
    // `created_at` is the wall clock of each side, and the order of the folders is this run's.
    const noClock = (rows: unknown[]) => hidden((rows as Row[]).map(({ created_at, ...r }) => r)).sort((x, y) => String(x.old_id).localeCompare(String(y.old_id)));
    const written = (path: string, aliases: unknown[]) => ({ aliases: noClock(aliases), rows: rowChanges(path, w.before, ["board_aliases"], hidden) });
    expect(written(w.pair.rustPath, w.pair.dump("rust").board_aliases!)).toEqual(cases.take("alias rows"));
    w.close();
  });

  test("the SQL is Bun's", async () => {
    const flat = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, String(v).replace(/\s+/g, " ")]).sort());
    const got = await rust.ask({ fn: "write.timerSql", args: {} });
    expect(flat(got.ok as Record<string, unknown>)).toEqual(cases.take("timer sql"));
  });
});
