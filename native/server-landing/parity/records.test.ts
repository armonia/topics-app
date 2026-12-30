/**
 * The records of a delivery, Rust against Bun.
 *
 *  1. the tests Bun already has for these files, run with Rust in their place
 *     (`records-preload.ts`);
 *  2. the same seeded boards and the same operations on two copies of a database,
 *     one through Bun and one through Rust: answers, errors and tables are equal;
 *  3. what only runs at boot.
 *
 *   cargo build --release --manifest-path native/server-landing/Cargo.toml --bin driver_records
 *   bun test ./native/server-landing/parity/records.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfillDeliveries } from "../../../server/services/delivery-backfill";
import * as feedback from "../../../server/services/delivery-feedback";
import { renderDeliverySheet, wrapText } from "../../../server/services/delivery-sheet";
import { findQueuedStallAsks, findStalledCards, landingPathReport, lastApprovalAt, lastForcedApprovalAt } from "../../../server/services/landing-path";
import * as pending from "../../../server/services/pending-delivery-store";
import { createTaskService } from "../../../server/services/tasks";
import { freshDb } from "../../../server/services/tasks-test-db";
import { createTasksShared, deliveryNotesInFlight, TaskServiceError } from "../../../server/services/tasks/shared";
import { createSharedDeliveryClaims } from "../../../server/services/tasks/shared-delivery-claims";
import { archivedSentence, mergedIntoNote, mergedIntoOf } from "../../../shared/card-merge-note";
import { applyWrites, rust, rustDeliveryClaims, rustDeliveryMethods, rustLandMethods } from "./records-bridge";

type Json = any;
const root = mkdtempSync(join(tmpdir(), "records-parity-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ROOT = join(import.meta.dir, "../../..");
const SUITES = [
  "server/services/tasks.delivery.test.ts",
  "server/services/tasks.system-delivery.test.ts",
  "server/services/tasks.same-tip-redelivery.test.ts",
  "server/services/tasks.landing.test.ts",
  "server/services/task-merge.test.ts",
  "server/services/tasks.review-bounce-cap.test.ts",
  "server/services/tasks.review-ask.test.ts",
  "server/services/tasks.parked-stall.test.ts",
  "server/services/tasks.workflow.test.ts",
  "server/services/tasks.wait-names-blocker.test.ts",
  "server/services/tasks.waited-out-sweep.test.ts",
  "server/services/tasks.delivery-probe.test.ts",
  "server/services/tasks.delivery-claims.test.ts",
  "server/services/tasks.test.ts",
  "server/services/landing-path.test.ts",
  "server/services/pending-delivery-store.test.ts",
  "server/services/delivery-sheet.test.ts",
  "tests/unit/delivery-diffstat.test.ts",
];

describe("the tests of Bun, with Rust in place", () => {
  for (const suite of SUITES) {
    test(suite, () => {
      const calls = join(root, "calls");
      writeFileSync(calls, "");
      const run = Bun.spawnSync(["bun", "test", "--preload", join(import.meta.dir, "records-preload.ts"), `./${suite}`], {
        cwd: ROOT, env: { ...process.env, TOPICS_RECORDS_CALLS: calls }, stdout: "pipe", stderr: "pipe",
      });
      const said = run.stderr.toString() + run.stdout.toString();
      const failed = said.split("\n").filter((l) => l.startsWith("(fail)") || /^error: /.test(l));
      expect({ exit: run.exitCode, failed, tail: run.exitCode ? said.slice(-1500) : "" }).toEqual({ exit: 0, failed: [], tail: "" });
      // A suite that never reached Rust proves nothing.
      expect(readFileSync(calls, "utf8").split("\n").length).toBeGreaterThan(1);
    }, 180_000);
  }
});

/** Repeatable choices (mulberry32). */
function dice(seed: number) {
  let s = seed;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!, chance: (p: number) => next() < p };
}

const T0 = Date.parse("2026-12-10T10:00:00.000Z");
const PROJECTS = ["pA", "pB"];
const BRANCHES = [null, "topics/a", "topics/b", "topics/a-b", "topics/c"];
const media = join(root, "media");
mkdirSync(join(media, "task-previews"), { recursive: true });
mkdirSync(join(media, "task-sheets"), { recursive: true });
["one", "two", "three"].forEach((name, i) => {
  const file = join(media, "task-previews", `${name}.png`);
  writeFileSync(file, i < 2 ? "same picture" : "another");
  utimesSync(file, 1_000_000 + i, 1_000_000 + i);
});
const PREVIEWS = [null, "", ...["one", "two", "three"].map((n) => join(media, "task-previews", `${n}.png`)), join(media, "task-sheets/x.svg"), "/shots/mine.png"];

function board(seed: number): { file: string; ids: string[] } {
  const { pick, chance } = dice(seed);
  const db = freshDb();
  db.run("CREATE TABLE IF NOT EXISTS activity_log (id TEXT, timestamp TEXT, category TEXT, level TEXT, title TEXT, entity_type TEXT, entity_id TEXT)");
  for (const topic of ["t1", "t2"]) db.run("INSERT OR IGNORE INTO topics (id) VALUES (?)", [topic]);
  let n = 0;
  const svc = createTaskService(db, { now: () => new Date(T0).toISOString(), uuid: () => `${String(++n).padStart(8, "0")}-seed` });
  const ids = Array.from({ length: 7 }, (_, i) => svc.create({ projectId: pick(PROJECTS), text: pick(["Fix the queue", "è «rotta» & <b>", "long ".repeat(30)]) + i }).id);
  const at = (m: number) => new Date(T0 - m * 60_000).toISOString();
  ids.forEach((id, i) => {
    const set: Json = {
      status: pick(["review", "review", "review", "in_progress", "todo", "done", "backlog"]),
      description: pick([null, "", "text", "aspetta: someone\nmore"]),
      delivery_branch: pick(BRANCHES), delivery_commit: pick([null, "aaaaaaa1", "bbbbbbb2"]),
      past_delivery_branches: pick([null, "", "topics/a", "topics/a topics/c", "topics/a-b"]),
      prior_branch: pick(BRANCHES), prior_commit: pick([null, "aaaaaaa1"]),
      delivery_files_changed: pick([null, 0, 3]), delivery_uncommitted_files: pick([null, 0, 2]), prior_uncommitted_files: pick([null, 4]),
      landing_state: pick([null, "landed", "unlanded", "superseded", "unpushed"]), landing_witnessed: pick([0, 1]),
      land_intent: pick([null, null, "human", "auto"]), land_intent_at: pick([null, at(50)]), stage: pick([null, null, "ci"]),
      human_ask: pick([null, null, "Which one?"]), preview_image: pick(PREVIEWS), preview_rejected: pick([null, '["/shots/mine.png"]']),
      same_tip_bounces: pick([0, 0, 1]), visible_preview_bounces: pick([0, 1, 2]), stay_local: pick([0, 0, 1]),
      dispatch_attempts: pick([0, 1, 3]), dispatch_state: pick([null, null, "needs_input", "waiting", "working"]), assigned_topic_id: pick([null, null, null, "t1"]),
      dispatch_deferred_until: pick([null, null, at(-10)]), done_actor: pick([null, "human", "system"]), reopened_actor: pick([null, "human", "system"]),
      deploy_state: pick([null, "proposed", "running"]), deploy_command_at_propose: pick([null, " ", "make deploy "]), checks_state: pick([null, "pass"]),
      archived: chance(0.08) ? 1 : 0, wait_reason: pick([null, "mail"]), wait_source: pick([null, "card"]),
      parent_task_id: i > 2 && chance(0.4) ? pick(ids.slice(0, i)) : null,
      blocked_by_task_id: i > 0 && chance(0.4) ? pick(ids.slice(0, i)) : null,
    };
    const columns = Object.keys(set);
    db.prepare(`UPDATE tasks SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...Object.values(set) as Json[], id);
    if (chance(0.4)) db.run("INSERT OR IGNORE INTO task_labels (task_id, label) VALUES (?, 'visibile')", [id]);
    if (chance(0.5)) db.run("INSERT INTO approvals (id, task_id, requested_by, approval_type, from_status, to_status, status, created_at) VALUES (?, ?, 'x', 'review', 'todo', 'done', 'pending', ?)", [`ap${i}`, id, at(5)]);
    const thread = Math.floor(dice(seed * 31 + i).next() * 8);
    for (let c = 0; c < thread; c++) {
      const kind = pick(["comment", "comment", "delivery", "status", "service", "review-note"]);
      const content = kind === "status" ? pick(["todo→in_progress", "review→in_progress · red", "in_progress→review", "todo→in_progress"])
        : pick(["Done, see `x`", "", "  ", "make it green please", "```question\nWhich?\n- A\n- B\n```", "[consegna] old note", "[CONSEGNA] older"]);
      db.run("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        [`c${i}-${c}`, id, pick(["agent:t1", "user", "system", "dispatcher", "guest:x", "Claude", "\tuser"]), content, kind, at(40 - c * pick([0, 3]))]);
    }
  });
  const file = join(root, `board-${seed}.db`);
  writeFileSync(file, db.serialize());
  db.close();
  return { file, ids };
}

/** The same board served by one of the two. */
function side(file: string, which: "bun" | "rust") {
  const copy = `${file}.${which}`;
  writeFileSync(copy, readFileSync(file));
  const db = new Database(copy);
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA synchronous = OFF");
  const clock = { t: T0 };
  let n = 0;
  const sheets: string[] = [];
  const opts = {
    now: () => new Date(clock.t).toISOString(), uuid: () => `${which}-${++n}`,
    writeDeliverySheet: (id: string, svg: string) => { sheets.push(svg); return join(media, "task-sheets", `${id}.svg`); },
  };
  const svc = createTaskService(db, opts) as Json;
  if (which === "rust") {
    const shared = createTasksShared(db, opts);
    shared.bindService(svc);
    Object.assign(svc, rustDeliveryMethods(db, opts, shared), rustLandMethods(db, opts, shared, () => []));
  }
  const tables = () => ({
    tasks: db.query("SELECT * FROM tasks ORDER BY rowid").all(),
    comments: db.query("SELECT * FROM task_comments ORDER BY rowid").all().map(({ id: _, ...row }: Json) => row),
    approvals: db.query("SELECT * FROM approvals ORDER BY rowid").all().map(({ id: _, ...row }: Json) => row),
    marks: db.query("SELECT category, level, title, entity_type, entity_id FROM activity_log ORDER BY rowid").all(),
    sheets,
  });
  return { db, svc, clock, tables, close: () => db.close() };
}

const OPERATIONS: Record<string, (d: ReturnType<typeof dice>, ids: string[]) => Json[]> = {
  deliverToReviewBySystem: ({ pick }, ids) => [{
    taskId: pick(ids), reason: pick(["", " ", "Turn over", "Turn over"]), cause: pick([undefined, "no_words"]), nextMove: pick([undefined, null, " ", "Approve or send back "]),
    uncommittedFiles: pick([undefined, null, 0, 3]), quietReason: pick([undefined, true]), deliveredTip: pick([undefined, null, "aaaaaaa1", "ccccccc3"]),
  }],
  retirePreview: ({ pick }, ids) => [{ taskId: pick(ids), reason: pick(["blank page ", " "]) }],
  sweepReviewPreviews: () => [],
  recordDelivery: ({ pick }, ids) => [{ taskId: pick(ids), branch: pick(["", ...BRANCHES]), commit: pick([null, "", "ddddddd4"]), stat: pick([null, undefined, { filesChanged: 2, insertions: 5, deletions: 0 }]) }],
  setDeliveryStat: ({ pick }, ids) => [{ taskId: pick(ids), filesChanged: 7, insertions: 1, deletions: 2 }],
  setDeliveryBranch: ({ pick }, ids) => [pick(ids), pick(["topics/a", "topics/z"])],
  rememberAttemptBranch: ({ pick }, ids) => [pick(ids), pick(["topics/a", " topics/z ", " ", "topics/a-b"])],
  reviewDecision: ({ pick }, ids) => [{ taskId: pick(ids), by: pick(["someone", "user", "system", "agent:t1", ""]), decision: pick(["approve", "reject"]), comment: pick([undefined, " ", "Not yet"]), projectId: pick([undefined, undefined, "pA"]), origin: pick([undefined, "board"]) }],
  merge: ({ pick }, ids) => [{ taskId: pick(ids), intoTaskId: pick(ids), by: pick(["someone", ""]), projectId: pick([undefined, undefined, "pA"]) }],
  setLandIntent: ({ pick }, ids) => [{ taskId: pick(ids), who: pick(["human", "auto", null]), inCi: pick([undefined, true]) }],
  recordLandingState: ({ pick }, ids) => [{ taskId: pick(ids), state: pick(["landed", "unlanded", "unverifiable", "superseded", "unpushed"]), checkedAt: "2026-12-10T09:00:00.000Z", witnessed: pick([undefined, true, false]) }],
  settleLanded: ({ pick }, ids) => [{ taskId: pick(ids), by: pick([undefined, "someone"]), reason: "landed: it is on main" }],
  countUnlanded: ({ pick }) => [pick([undefined, "pA", ""])],
  proposeDeploy: ({ pick }, ids) => [{ taskId: pick(ids), command: pick(["make deploy", "  "]) }],
  beginDeploy: ({ pick }, ids) => [{ taskId: pick(ids) }],
  finishDeploy: ({ pick }, ids) => [{ taskId: pick(ids), ok: pick([true, false]), detail: "log" }],
};

function outcome(svc: Json, name: string, args: Json[]): Json {
  try { return { value: JSON.parse(JSON.stringify(svc[name](...args) ?? null)) }; }
  catch (error) { return error instanceof TaskServiceError ? { code: error.code, message: error.message } : { thrown: true }; }
}

test("the same operations leave the same board, errors included", () => {
  const seen: Record<string, { ok: number; refused: number }> = {};
  const spent = { bun: 0, rust: 0 };
  for (let seed = 1; seed <= 120; seed++) {
    const { file, ids } = board(seed);
    const [bun, rs] = [side(file, "bun"), side(file, "rust")];
    const d = dice(seed + 7_000);
    const known = [...ids, "gone"];
    for (let step = 0; step < 14; step++) {
      const name = d.pick(Object.keys(OPERATIONS));
      const args = OPERATIONS[name]!(d, known);
      bun.clock.t = rs.clock.t = T0 + step * 60_000;
      const start = performance.now();
      const a = outcome(bun.svc, name, args);
      const middle = performance.now();
      const b = outcome(rs.svc, name, args);
      spent.bun += middle - start;
      spent.rust += performance.now() - middle;
      const where = `seed ${seed}, step ${step}: ${name} ${JSON.stringify(args)}`;
      expect({ where, outcome: b }).toEqual({ where, outcome: a });
      expect({ where, ...rs.tables() }).toEqual({ where, ...bun.tables() });
      const count = (seen[name] ??= { ok: 0, refused: 0 });
      if ("value" in a) count.ok++; else count.refused++;
    }
    bun.close();
    rs.close();
  }
  console.log(`1680 operations: Bun ${spent.bun.toFixed(0)} ms, Rust over the pipe ${spent.rust.toFixed(0)} ms`, seen);
  for (const name of Object.keys(OPERATIONS)) expect({ name, ok: (seen[name]?.ok ?? 0) > 5 }).toEqual({ name, ok: true });
}, 300_000);

const REFUSALS: Array<[string, Json, (db: Database, a: string, b: string) => void, (a: string, b: string) => [string, Json]]> = [
  ["a card not in review is not decided", "invalid_transition", (db, a) => db.run("UPDATE tasks SET status = 'todo' WHERE id = ?", [a]), (a) => ["reviewDecision", { taskId: a, by: "user", decision: "approve" }]],
  ["a parent with open steps is not approved", "open_subtasks", (db, a, b) => { db.run("UPDATE tasks SET status = 'review' WHERE id = ?", [a]); db.run("UPDATE tasks SET parent_task_id = ?, status = 'todo' WHERE id = ?", [a, b]); }, (a) => ["reviewDecision", { taskId: a, by: "user", decision: "approve" }]],
  ["another board's card is not found", "not_found", (db, a) => db.run("UPDATE tasks SET status = 'review' WHERE id = ?", [a]), (a) => ["reviewDecision", { taskId: a, by: "user", decision: "approve", projectId: "other" }]],
  ["a card does not merge with itself", "invalid_input", () => {}, (a) => ["merge", { taskId: a, intoTaskId: a, by: "user" }]],
  ["an archived card does not merge", "invalid_transition", (db, a) => db.run("UPDATE tasks SET archived = 1 WHERE id = ?", [a]), (a, b) => ["merge", { taskId: a, intoTaskId: b, by: "user" }]],
  ["cards of two boards do not merge", "invalid_transition", (db, a) => db.run("UPDATE tasks SET project_id = 'pB' WHERE id = ?", [a]), (a, b) => ["merge", { taskId: a, intoTaskId: b, by: "user" }]],
  ["a card with a live agent does not merge", "invalid_transition", (db, a) => db.run("UPDATE tasks SET dispatch_state = 'working' WHERE id = ?", [a]), (a, b) => ["merge", { taskId: a, intoTaskId: b, by: "user" }]],
  ["a card does not merge into its own subtask", "invalid_transition", (db, a, b) => db.run("UPDATE tasks SET parent_task_id = ? WHERE id = ?", [a, b]), (a, b) => ["merge", { taskId: a, intoTaskId: b, by: "user" }]],
];

describe("what stops a decision in Bun stops it in Rust", () => {
  for (const [name, code, prepare, call] of REFUSALS) {
    test(name, () => {
      const seedDb = freshDb();
      seedDb.run("CREATE TABLE IF NOT EXISTS activity_log (id TEXT, timestamp TEXT, category TEXT, level TEXT, title TEXT, entity_type TEXT, entity_id TEXT)");
      const svc = createTaskService(seedDb);
      const [a, b] = [svc.create({ projectId: "pA", text: "Alpha work" }).id, svc.create({ projectId: "pA", text: "Beta thing" }).id];
      prepare(seedDb, a, b);
      const file = join(root, `refusal-${code}-${a}.db`);
      writeFileSync(file, seedDb.serialize());
      const [bun, rs] = [side(file, "bun"), side(file, "rust")];
      const [op, args] = call(a, b);
      const before = rs.tables();
      const said = outcome(rs.svc, op, [args]);
      expect(said.code).toBe(code);
      expect(said).toEqual(outcome(bun.svc, op, [args]));
      expect(rs.tables()).toEqual(before);
    });
  }
});

test("the backfill writes what Bun writes", async () => {
  for (let seed = 500; seed < 530; seed++) {
    const { file } = board(seed);
    const [bun, rs] = [side(file, "bun"), side(file, "rust")];
    const hash = (id: string) => [...id].reduce((s, c) => s + c.charCodeAt(0), seed);
    const kept: Json = { bun: [], rust: [] };
    const answers = (who: "bun" | "rust") => ({
      delivered: (id: string) => (hash(id) % 5 ? { repoPath: "/r", branch: `topics/${id}` } : null),
      own: (branch: string) => (hash(branch) % 4 ? { branch: `${branch}-own`, commit: hash(branch) % 3 ? "eeeeeee5" : null } : null),
      stat: (branch: string) => (hash(branch) % 2 ? { filesChanged: 4, insertions: 9, deletions: 1 } : null),
      keep: (a: Json) => { kept[who].push(a); },
    });
    const b = answers("bun");
    await backfillDeliveries({
      db: bun.db, projectStore: {} as never, svc: bun.svc, workspaceDir: "", extraPaths: () => [], buildProjectCandidates: () => [], deliveryBranchDeps: () => null,
      resolveDeliveryBranch: async (_: null, id: string) => b.delivered(id), resolveMainRef: async () => { throw new Error("no main"); },
      deliveryPointer: async (_r, branch, o) => { expect(o?.mainRef).toBe("main"); return b.own(branch); },
      worktreeDiffStat: async (_c, o) => b.stat(o.branch!), keepDeliveryCommit: async (a) => b.keep([a.repoPath, a.taskId, a.commit]),
    });
    const r = answers("rust");
    const shared = createTasksShared(rs.db, { now: () => new Date(T0).toISOString() });
    rust("backfillDeliveries", rs.db, {}, {
      deliveredBranch: (id) => r.delivered(id), mainRef: () => null, ownCommit: ([, branch]) => r.own(branch), diffStat: ([, branch]) => r.stat(branch), keepCommit: (a) => r.keep(a),
      write: (writes) => applyWrites(rs.db, writes, shared), ensureSheet: () => {},
    });
    const numbers = (db: Database) => db.query("SELECT id, delivery_branch, delivery_commit, past_delivery_branches, delivery_files_changed, delivery_insertions, landing_state, landing_witnessed FROM tasks").all();
    expect(numbers(rs.db)).toEqual(numbers(bun.db));
    expect(kept.rust).toEqual(kept.bun);
  }
});

test("path report, stalled cards and approvals read the same", async () => {
  let seen = 0;
  for (let seed = 700; seed < 760; seed++) {
    const { pick, next } = dice(seed);
    const { file, ids } = board(seed);
    const db = new Database(file);
    const at = () => new Date(T0 - Math.floor(next() * 12 * 24 * 60) * 60_000 - Math.floor(next() * 60_000)).toISOString();
    for (let i = 0; i < 60; i++) {
      db.run("INSERT INTO activity_log VALUES (?, ?, 'landing-path', 'info', ?, 'task', ?)", [`m${i}`, at(), pick(["entered", "ci_green", "ci_green", "landed", "landed", "approved", "approved_over_red"]), pick(ids)]);
      db.run("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, 'system', ?, 'service', ?)", [`w${i}`, pick(ids), pick(["Red again\nmore", "  a \t b  ", "😀".repeat(150), "è ferma"]), at()]);
    }
    db.run("UPDATE tasks SET stage = 'ci', land_intent = 'auto', human_ask = NULL WHERE rowid % 2 = 0");
    for (const days of [1, 7]) expect(rust("landingPathReport", db, { now: T0, days, top: 3 })).toEqual(landingPathReport(db, T0, days, 3));
    const queued = (_: string, id: string) => id.charCodeAt(7) % 2 === 0;
    const github = (id: string) => (["queued", "out", "unknown"] as const)[(id.charCodeAt(7) + seed) % 3]!;
    const stalled = await findStalledCards(db, T0, queued, async (_, id) => github(id), 30);
    expect(rust("findStalledCards", db, { now: T0, limitMinutes: 30 }, { queued: ([p, t]) => queued(p, t), githubQueue: ([, t]) => github(t) })).toEqual(stalled);
    seen += stalled.length;
    db.run("UPDATE tasks SET human_ask = 'Fase CI ferma da 61 min' WHERE rowid % 4 = 0"); // allow-italian: server wording
    const asks = rust("stallAsks", db, {}).map(([projectId, taskId]: string[]) => ({ taskId, projectId }));
    expect(asks).toEqual(await findQueuedStallAsks(db, async () => "queued"));
    for (const taskId of ids) {
      expect(rust("lastApprovalAt", db, { taskId })).toBe(lastApprovalAt(db, taskId));
      expect(rust("lastForcedApprovalAt", db, { taskId })).toBe(lastForcedApprovalAt(db, taskId));
    }
    db.close();
  }
  expect(seen).toBeGreaterThan(0);
});

const WORDS = ["fix", "è", "«ok»", "<b>&'\"", "😀😀", "supercalifragilistic", "\u00a0", "\ufeff", "\n\n", "\u0085", "```zone\nx\n```", "```question\nWhich one?\n- yes\n- no\n```", "{title}", "$&", "a"];

test("sheets, feedback and merge notes are the same text", () => {
  const { pick, next } = dice(42);
  const phrase = (n: number) => Array.from({ length: Math.floor(next() * n) }, () => pick(WORDS)).join(pick([" ", " ", ""]));
  for (let i = 0; i < 1_500; i++) {
    const text = phrase(40);
    const [perLine, maxLines] = [pick([1, 2, 5, 34, 62]), pick([0, 1, 3])];
    // A cut through a surrogate pair leaves half of it in Bun; on disk and in the database that half is U+FFFD, what Rust holds.
    expect(rust("wrapText", null, { text, perLine, maxLines })).toEqual(wrapText(text, perLine, maxLines).map((line) => line.toWellFormed()));
    const sheet: Json = {
      taskId: phrase(4) + "0a1b2c3d4e", title: phrase(12), branch: pick([null, "", "topics/a"]), commit: pick([null, "", "aaaaaaa1"]), filesChanged: pick([null, 0, 3]), uncommittedFiles: pick([null, 0, 2]),
      subtasksDone: 1, subtasksTotal: pick([0, 4]), labels: [phrase(3), "", phrase(4), "third", "fourth"], summary: pick([null, "", phrase(30)]),
    };
    expect(rust("renderDeliverySheet", null, sheet)).toBe(renderDeliverySheet(sheet).toWellFormed());
    const thread = Array.from({ length: 9 }, (_, c) => ({ id: `${pick(["é", ""])}${c}-ab-cd-ef${c}`, author: pick(["user", " USER ", "guest:1", "agent:x", "İuser"]), content: phrase(6), kind: pick([undefined, "comment", "delivery"]), createdAt: String(pick([1, 2, 3, 4, 5])) }));
    const items = feedback.pickFeedback(thread);
    expect(rust("pickFeedback", null, { thread })).toEqual(items);
    const summary = items.map((f) => `[${f.tag.toUpperCase()}]${pick(["", " ", "\u00a0"])}${pick(["yes", "SÌ:", "si", "no", "nope", "sì,", "yes😀", "ſi", "maybe"])}`).join("\n");
    expect(rust("unansweredFeedback", null, { items, summary })).toEqual(feedback.unansweredFeedback(items, summary));
    expect(rust("formatFeedbackList", null, { items })).toBe(feedback.formatFeedbackList(items));
    const note = mergedIntoNote("0a1b2c3d", phrase(5));
    expect(rust("mergedIntoNote", null, { id: "0a1b2c3d", title: phrase(0) })).toBe(mergedIntoNote("0a1b2c3d", ""));
    const comments = [{ kind: "review-note", content: note }, { kind: pick(["comment", "review-note"]), content: pick([undefined, `${note}\n`, note.replace("0a", "zz")]) }];
    expect(rust("mergedIntoOf", null, { comments })).toEqual(mergedIntoOf(comments));
    expect(rust("archivedSentence", null, { comments })).toBe(archivedSentence(comments));
  }
});

test("a pending delivery is stored byte for byte as Bun stores it", () => {
  const stores = ["bun", "rust"].map((who) => {
    const db = new Database(join(root, `pending-${who}.db`), { create: true });
    db.run("CREATE TABLE pending_deliveries (task_id TEXT PRIMARY KEY, pathname TEXT NOT NULL, body_json TEXT NOT NULL, commit_sha TEXT, created_at TEXT NOT NULL, rounds INTEGER NOT NULL DEFAULT 0)");
    return db;
  }) as [Database, Database];
  const body = { summary: "è 😀 \u2028 \"x\"", n: 1.5, big: 1e21, 10: "ten", nested: { b: [null, true], a: -0 } };
  for (const commit of [null, "aaa", null, "bbb", "bbb"]) {
    pending.savePendingDelivery(stores[0], { taskId: "c", pathname: "/p", body, commit });
    rust("savePending", stores[1], { taskId: "c", pathname: "/p", body, commit });
    expect(rust("bumpPending", stores[1], { taskId: "c" })).toBe(pending.bumpPendingDeliveryRound(stores[0], "c"));
    const [a, b] = stores.map((db) => db.query("SELECT task_id, pathname, body_json, commit_sha, rounds FROM pending_deliveries").all());
    expect(b).toEqual(a!);
  }
  for (const db of stores) db.run("INSERT INTO pending_deliveries VALUES ('broken', '/p', '[1]', NULL, 'x', 0)");
  expect(rust("loadPending", stores[1], {})).toEqual(pending.loadPendingDeliveries(stores[0]));
  expect(stores.map((db) => db.query("SELECT COUNT(*) AS n FROM pending_deliveries").get())).toEqual([{ n: 1 }, { n: 1 }]);
});

// Git answers after the update returns: the note of a delivery that was replaced meanwhile must be dropped.
test("a late note of an earlier delivery is never written", async () => {
  for (const which of ["bun", "rust"] as const) {
    const db = freshDb();
    const id = createTaskService(db).create({ projectId: "pA", text: "Late note" }).id;
    const file = join(root, `late-${which}.db`);
    writeFileSync(file, db.serialize());
    db.close();
    const onDisk = new Database(file);
    const shared = createTasksShared(onDisk, {}) as Json;
    const bun = createSharedDeliveryClaims(onDisk, {}, shared);
    const claims: Json = which === "bun" ? bun : rustDeliveryClaims(onDisk, {}, shared, bun);
    const written: string[] = [];
    const said = (content: string) => onDisk.run("INSERT OR REPLACE INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('c', ?, 'agent:t1', ?, 'delivery', '2026-12-10T10:00:00.000Z')", [id, content]);
    const annotate = () => claims.annotateDeliveryClaims(id, undefined, (a: Json) => { written.push(a.content); });
    said("Done, commit 0000000deadbee1.");
    annotate();
    await deliveryNotesInFlight();
    expect({ which, notes: written.length, names: written[0]?.includes("0000000deadbee1") }).toEqual({ which, notes: 1, names: true });
    written.length = 0;
    annotate();
    said("I rewrote the sentence, no claim left.");
    annotate();
    await deliveryNotesInFlight();
    expect({ which, written }).toEqual({ which, written: [] });
    onDisk.close();
  }
}, 60_000);

describe("the passes at boot", () => {
  function boot(op: string, answers: Record<string, (a: Json) => unknown>, args: Json = {}) {
    const { file } = board(900);
    const rs = side(file, "rust");
    const said: Json[] = [];
    const shared = createTasksShared(rs.db, { now: () => new Date(T0).toISOString() });
    shared.bindService(rs.svc);
    const ids = (rs.db.query("SELECT id FROM tasks").all() as Json[]).map((r) => r.id as string);
    const cards = ids.slice(0, 3);
    rs.db.run("UPDATE tasks SET parent_task_id = NULL, archived = 0, landing_state = NULL, status = 'review', project_id = 'pA', assigned_topic_id = NULL");
    const run = () => rust(op, rs.db, args, {
      now: () => new Date(T0).toISOString(), write: (w) => applyWrites(rs.db, w, shared), card: (id) => shared.rowToTask(shared.getTaskRow(id)), cardInFull: (id) => rs.svc.get(id)?.task,
      addComment: (c) => { said.push([c.taskId, c.content]); }, logStatus: () => {}, hasActiveChildren: () => false, releaseWaits: () => {}, broadcast: (f) => { said.push([f.type, f.projectId, f.task.id]); },
      selectableProjects: () => ["/w/a", "/w/a", "/w/b"], projectIdForPath: (p) => (p === "/w/a" ? "pA" : "pZ"), ...answers,
    });
    return { rs, cards, said, run };
  }
  const row = (db: Database, id: string) => db.query("SELECT status, landing_state, landing_witnessed FROM tasks WHERE id = ?").get(id);

  test("a push of main closes only the cards whose own merge is on it", () => {
    let asked: Json;
    const { rs, cards: [on, off, mute], said, run } = boot("sweepUnpushedLands", {
      pushMains: (repos) => { expect(repos).toEqual(["/w/a", "/w/b"]); return { pushed: [["/w/a", 2], ["/w/b", 0]] }; },
      judge: ([repo, cards]) => { if (repo === "/w/a") asked = cards; return cards.map(([id]: [string]) => (id === on ? true : id === off ? false : null)); },
    });
    for (const id of [on, off, mute]) rs.db.run("UPDATE tasks SET landing_state = 'unpushed', landing_witnessed = 0 WHERE id = ?", [id!]);
    run();
    expect(asked).toHaveLength(3);
    expect(row(rs.db, on!)).toEqual({ status: "done", landing_state: "landed", landing_witnessed: 1 });
    expect(row(rs.db, off!)).toEqual({ status: "review", landing_state: "unlanded", landing_witnessed: 0 });
    expect(row(rs.db, mute!)).toEqual({ status: "review", landing_state: "unpushed", landing_witnessed: 0 });
    // The words are those of the Bun file.
    const source = readFileSync(join(ROOT, "server/boot/delivery-audit.ts"), "utf8");
    for (const [id, text] of said.filter((s) => s.length === 2)) { expect([on, off]).toContain(id); expect(source).toContain(text); }
    expect(said).toHaveLength(4);
  });

  test("a card with a commit left on its branch stays open and hears which", () => {
    const { rs, cards: [half], said, run } = boot("sweepUnpushedLands", {
      pushMains: () => ({ pushed: [["/w/a", 1]] }),
      judge: ([, cards]) => cards.map(([id]: [string]) => (id === half ? "a11fee0000aa" : null)),
    });
    rs.db.run("UPDATE tasks SET landing_state = 'unpushed' WHERE id = ?", [half!]);
    run();
    expect(row(rs.db, half!)).toMatchObject({ status: "review", landing_state: "unlanded" });
    expect(said.filter((s) => s.length === 2)).toEqual([[half, "La card non si chiude: sul ramo c'è anche il commit a11fee0000, che non è su main. Consegnala di nuovo, oppure approvala come superata."]]);
  });

  test("only cards with a branch, a known checkout and something left to close are asked to GitHub", () => {
    let asked: Json[] = [];
    const { rs, cards, said, run } = boot("sweepMergedPullRequests", { settleMerged: (c) => { asked = c; return [cards[0]]; } });
    rs.db.run("UPDATE tasks SET delivery_branch = NULL, prior_branch = ' '");
    rs.db.run("UPDATE tasks SET prior_branch = 'topics/p', prior_commit = 'aaaaaaa1', delivery_commit = '' WHERE id = ?", [cards[0]!]);
    rs.db.run("UPDATE tasks SET delivery_branch = 'topics/d', status = 'done', landing_state = 'landed' WHERE id = ?", [cards[1]!]);
    rs.db.run("UPDATE tasks SET delivery_branch = 'topics/e', project_id = 'elsewhere' WHERE id = ?", [cards[2]!]);
    run();
    expect(asked).toEqual([expect.objectContaining({ id: cards[0], branch: "topics/p", deliveryCommit: "aaaaaaa1", repoPath: "/w/a", projectId: "pA" })]);
    expect(said).toEqual([["task:updated", "pA", cards[0]]]);
  });

  test("quiet mode keeps the audit and leaves the repositories alone", () => {
    const done: string[] = [];
    const answers = {
      audit: () => { done.push("audit"); }, projects: () => [root, root, "/nowhere"], cardsWithRefs: () => ["gone"],
      pruneRefs: ([, days, lives]: Json) => { done.push(`refs ${days} ${JSON.stringify(lives)}`); }, pruneCarry: () => { done.push("carry"); }, finishedBranches: (repos: Json) => { done.push(`branches ${repos.length}`); },
    };
    boot("runLandingAudit", { ...answers, quietSkip: () => true }, { days: 30 }).run();
    expect(done.splice(0)).toEqual(["audit"]);
    boot("runLandingAudit", { ...answers, quietSkip: () => false }, { days: 30 }).run();
    expect(done.splice(0)).toEqual(["audit", 'refs 30 [["gone",null,null]]', "carry", "branches 1"]);
    boot("runLandingAudit", { ...answers, quietSkip: () => false }, { days: null }).run();
    expect(done).toEqual(["audit", "branches 1"]);
  });

  test("the caps read from the environment", () => {
    const number = (raw: string | undefined, fallback: number) => Number(raw ?? fallback);
    for (const env of [undefined, "", "0", "-1", "12", " 7 ", "1.5", "x"]) {
      const days = number(env, 30);
      expect(rust("refRetention", null, { env })).toBe(Number.isFinite(days) && days > 0 ? days : null);
      const cap = Number(env);
      expect(rust("chatPreviewCap", null, { env })).toBe(Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : 2);
    }
  });
});

// LAND-35: a commit replacing one already judged leaves the same line on both boards.
test("a new commit after a verdict is said on the thread by both", () => {
  const { file, ids } = board(3);
  const [bun, rs] = [side(file, "bun"), side(file, "rust")];
  const id = ids[0]!;
  for (const s of [bun, rs]) {
    s.db.run("UPDATE tasks SET status = 'review', delivery_commit = 'aaaaaaa1', review_at = ? WHERE id = ?", [new Date(T0 - 60_000).toISOString(), id]);
    s.db.run("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('v', ?, 'agent:t2', 'Verdetto: unire', 'comment', ?)", [id, new Date(T0).toISOString()]);
    outcome(s.svc, "recordDelivery", [{ taskId: id, branch: "topics/a", commit: "ddddddd4" }]);
  }
  expect(rs.tables()).toEqual(bun.tables());
  expect(bun.tables().comments.filter((c: Json) => c.content.startsWith("Nuovo commit consegnato:"))).toHaveLength(1);
  bun.close();
  rs.close();
});
