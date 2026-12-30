/**
 * Goals, questions and wakes: the Bun functions and the Rust ones on the same inputs.
 *
 *   cargo build --release --manifest-path native/server-chat-around/Cargo.toml
 *   bun test ./native/server-chat-around/parity.goals.test.ts
 *
 * The collaborators owned by other crates are faked on both sides with the same
 * script; what is compared is the sequence of effects and the rows written.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as goals from "../../server/services/goals";
import { createGoalContinuation, goalContinuationForChatRoute, backgroundOfTurn, goalCheckInDelayMs } from "../../server/services/goal-continuation";
import { TOOL_BUDGET_RESUME_TEXT, toolBudgetStopNotice, goalStopNotice } from "../../server/services/goal-loop";
import { MAX_ITERATIONS } from "../../server/providers/native/agent-loop";
import { continueAfterTurnEndHook, goalBoughtTurn, hookChainLength, lastRowIdOf } from "../../server/services/hook-continuation";
import { createSavingHold, type SavingHold } from "../../server/services/saving-hold";
import * as wakes from "../../server/services/subagent-wake";
import { subagentWakeText } from "../../server/lib/subagent-wake-text";
import { formatSubAgentExitBody } from "../../server/routes/subagent-exit";
import { releaseHeld } from "../../server/services/turn-gate";
import { resetBudgetsCacheForTests } from "../../server/lib/saving-phase";
import { userRowMarks, repeatedRowMarks, answersWakeRow } from "../../server/lib/user-row-marks";
import { waitingAskStartedAt } from "../../server/lib/waiting-ask";
import * as ask from "../../server/lib/ask-answer-routing";
import { createAnswerRelay, onFirstModelEvent, owedAnswerOf, type Carry } from "../../server/lib/answer-relay";
import { announceTurnEnded } from "../../server/lib/turn-ended";
import { MACHINE_ROW_KINDS } from "../../shared/prompt-number";
import { startDriver } from "./driver";

const root = mkdtempSync(join(tmpdir(), "parity-goals-"));
let driver: ReturnType<typeof startDriver>;
let dbs = 0;
const savedTz = process.env.TZ;

beforeAll(() => {
  process.env.TZ = "Europe/Rome";
  driver = startDriver({ ...process.env, TZ: "Europe/Rome" });
});
afterAll(() => {
  driver?.stop();
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
  delete process.env.USAGE_HUB_BUDGETS;
  resetBudgetsCacheForTests();
  rmSync(root, { recursive: true, force: true });
});

async function rust<T = unknown>(fn: string, ...args: unknown[]): Promise<T> {
  const answer = await driver.ask("goals", fn, ...args);
  if (answer.err !== undefined) throw new Error(answer.err);
  return answer.ok as T;
}

const json = <T>(v: T): T => (v === undefined ? (null as T) : JSON.parse(JSON.stringify(v)));

/** Random ids become their order of appearance, stamps become `T`. */
function stable(value: unknown): unknown {
  const seen = new Map<string, number>();
  return JSON.parse(
    JSON.stringify(value ?? null)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => `U${seen.get(id) ?? (seen.set(id, seen.size), seen.size - 1)}`)
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "T"),
  );
}

const SCHEMA = [
  "CREATE TABLE topics (id TEXT PRIMARY KEY)",
  readFileSync(join(import.meta.dir, "../../server/db/migrations/064-topic-goals.sql"), "utf8"),
  readFileSync(join(import.meta.dir, "../../server/db/migrations/20260903232650-goal-continuazione.sql"), "utf8"),
  "CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, blocks TEXT, tool_calls TEXT, partial INTEGER, timestamp TEXT, sort_order INTEGER, parent_id TEXT, branch_index INTEGER)",
  "CREATE TABLE tasks (status TEXT, assigned_topic_id TEXT)",
  "CREATE TABLE resend_counts (session_key TEXT, message_id TEXT, last_copy_id TEXT)",
  "INSERT INTO topics (id) VALUES ('t1'), ('t2')",
];

function newDb(seed: (db: Database) => void = () => {}): { path: string; db: Database } {
  const path = join(root, `db-${++dbs}.sqlite`);
  const db = new Database(path);
  for (const statement of SCHEMA) db.run(statement);
  seed(db);
  return { path, db };
}

// --- goals -------------------------------------------------------------------

type Op = Record<string, any>;

function bunGoals(db: Database, ops: Op[]): unknown[] {
  const answers: Array<{ ok?: any; err?: string }> = [];
  for (const raw of ops) {
    const op = { ...raw };
    if (typeof op.id === "string" && op.id.startsWith("$")) op.id = answers[Number(op.id.slice(1))]?.ok?.id ?? null;
    const run: Record<string, () => unknown> = {
      active: () => goals.getActiveGoal(db, op.topicId),
      list: () => goals.listGoals(db, op.topicId),
      get: () => goals.getGoal(db, op.id),
      set: () => goals.setGoal(db, { topicId: op.topicId, content: op.content, createdBy: op.createdBy }),
      close: () => goals.closeGoal(db, op.id, op.status),
      loop: () => goals.setGoalLoop(db, op.id, op.loop),
      promote: () => goals.promoteGoal(db, op.id),
      reopen: () => goals.reopenGoal(db, op.id),
      steps: () => goals.replaceSteps(db, op.id, op.steps),
      context: () => goals.goalContextContent(goals.getGoal(db, op.id)),
      hint: () => goals.goalToolsHintContent(),
    };
    try { answers.push({ ok: json(run[op.op]!()) }); } catch (e) { answers.push({ err: (e as Error).message }); }
  }
  return answers;
}

test("goals: same answers, errors and rows", async () => {
  const ops: Op[] = [
    { op: "active", topicId: "t1" },
    { op: "set", topicId: "t1", content: "  ship the thing \n" },
    { op: "set", topicId: "t1", content: " \u00a0\ufeff " },
    { op: "steps", id: "$1", steps: [{ content: " first ", status: "completed" }, { content: "" }, { content: 42, status: "nope" }, {}, { content: "third", status: "in_progress" }] },
    { op: "context", id: "$1" },
    { op: "loop", id: "$1", loop: { continuations: 3 } },
    { op: "loop", id: "$1", loop: { state: "bogus", idleTurns: 1 } },
    { op: "set", topicId: "t1", content: "proposal", createdBy: "agent" },
    { op: "promote", id: "$7" },
    { op: "promote", id: "$7" },
    { op: "close", id: "$1", status: "achieved" },
    { op: "close", id: "$7", status: "achieved" },
    { op: "close", id: "$7", status: "abandoned" },
    { op: "context", id: "$7" },
    { op: "reopen", id: "$1" },
    { op: "get", id: "$1" },
    { op: "get", id: "missing" },
    { op: "close", id: "missing", status: "achieved" },
    { op: "hint" },
  ];
  const a = newDb();
  const b = newDb();
  const bun = bunGoals(a.db, ops);
  const got = await rust("goals", b.path, ops);
  expect(stable(got)).toEqual(stable(bun));
  // History order within one millisecond is by rowid on both.
  const rows = (db: Database) => stable(db.query("SELECT * FROM topic_goals ORDER BY rowid").all());
  expect(rows(new Database(b.path))).toEqual(rows(a.db));
});

test("goals: what SQLite refuses is refused on both", async () => {
  const ops: Op[] = [{ op: "set", topicId: "nobody", content: "x" }, { op: "set", topicId: "t1", content: "y" }, { op: "close", id: "$1", status: "weird" }];
  const a = newDb((db) => db.run("PRAGMA foreign_keys = ON"));
  const b = newDb();
  const bun = bunGoals(a.db, ops) as Array<{ err?: string }>;
  const got = await rust<Array<{ err?: string }>>("goals", b.path, ops);
  expect(got.map((r) => r.err !== undefined)).toEqual(bun.map((r) => r.err !== undefined));
});

// --- reading rows ------------------------------------------------------------

describe("questions waiting on the row", () => {
  const waiting = (status: string, extra: object = {}) => JSON.stringify([{ name: "x", status, ...extra }]);
  const block = (status: string, extra: object = {}) => JSON.stringify([{ kind: "text" }, { kind: "tool", toolCall: { status, ...extra } }]);
  const cases: Array<[string | null, string | null, number | null, boolean]> = [
    [waiting("waiting_for_input", { startedAt: 5 }), null, 9, false],
    [waiting("awaiting_permission"), null, 9, false],
    [waiting("awaiting_permission"), null, null, false],
    [waiting("running"), block("waiting_for_input", { startedAt: 7 }), null, false],
    [waiting("waiting_for_input", { askerGone: true }), null, 9, true],
    [waiting("waiting_for_input", { askerGone: true }), null, 9, false],
    [waiting("waiting_for_input", { startedAt: -3 }), null, 9, false],
    ["not json", block("waiting_for_input"), 9, false],
    ["{}", null, 9, false],
    [null, null, 9, false],
    [null, "[null]", 9, false],
  ];
  test("waitingAskStartedAt", async () => {
    for (const [calls, blocks, now, liveOnly] of cases) {
      const bun = waitingAskStartedAt(calls, blocks, now ?? undefined, { liveOnly });
      expect(await rust("waiting", calls, blocks, now, liveOnly)).toEqual(bun);
    }
  });

  test("ask routing and the last active rows", async () => {
    const rows = [
      { id: "m3", tool_calls: null, blocks: "turn interrupted" },
      { id: "m2", tool_calls: '[{"id":"q1","name":"mcp__topics__ask_user_question"}]', blocks: null },
      { id: "m1", tool_calls: '[{"id":"p9","name":"Bash"}]', blocks: null },
    ];
    const decode = (v: unknown) => v as string | null;
    for (const id of ["q1", "p9", "", "zz", "ask"]) {
      expect(await rust("ask", rows, id)).toEqual([ask.rowsCarryAsk(rows, id, decode), ask.rowCarryingAsk(rows, id, decode), ask.rowCarryingTool(rows, id, decode)]);
    }
    const { path, db } = newDb((db) => {
      for (const [i, r] of rows.entries()) db.run("INSERT INTO messages (id, session_key, tool_calls, blocks, sort_order) VALUES (?, 's', ?, ?, ?)", [r.id, r.tool_calls, r.blocks, 3 - i]);
    });
    const ids = ["m1", "gone", "m2", "m3"];
    for (const limit of [20, 2, 0]) {
      const bun = ask.recentActiveRows({ db, loadActiveThread: () => ids.map((id) => ({ id })) } as never, "s", limit);
      expect(await rust("recent", path, ids, limit)).toEqual(bun);
    }
  });
});

test("userRowMarks", async () => {
  const card = { agentId: "a", name: "n", turn: 1, status: "completed", text: "t", extra: 1 };
  const repeats = [{ kind: "goal-nudge", attempt: 2 }, { kind: "process-exit", processId: "p", wake: true }, { kind: "dispatched-envelope", commentIds: ["c"], wake: true }, { kind: "tool-budget-resume" }];
  const route = { from: { kind: "chat", id: "a", name: "A", topicId: "a" }, to: { kind: "chat", id: "b", name: "B", topicId: "b" } };
  const origins = [
    {}, { goalNudge: 2.7 }, { goalNudge: 0 }, { goalNudge: "2" }, { hookNudge: 1, toolBudgetResume: 3 },
    { hookNudge: 1, hookAsker: { hook: "look-back.sh", endOfWork: true } }, { hookNudge: 1, hookAsker: { hook: "", endOfWork: "yes" } }, { hookAsker: { hook: "x" } },
    { dispatched: true }, { dispatched: true, commentIds: ["a", "", 3, "b"] }, { cardOutcome: true }, { dispatched: true, cardOutcome: true },
    { processExit: { processId: "p1", exitCode: 0, label: "build" } }, { processExit: { processId: "p1", exitCode: "1" } }, { processExit: { processId: "" } },
    { scheduledJob: { jobId: "j", runId: "r" } }, { scheduledJob: { jobId: "j" } },
    { subagentResults: [card, { ...card, status: "weird" }, null] }, { subagentResults: [card], subagentResultsShown: true },
    { repeats }, { repeats, resumed: true }, { goalNudge: 1, repeats }, { repeats: [] },
    ...[{}, { goalNudge: 1 }, { repeats }, { dispatched: true }, { dispatched: true, commentIds: ["a"] }, { scheduledJob: { jobId: "j", runId: "r" } }].map((o) => ({ ...o, route })),
    { cardOutcome: true, cards: [route.from] }, { cardOutcome: true, cards: [] }, { dispatched: true, cards: [route.from] }, { repeats: [{ kind: "agent-message", route }] },
  ];
  for (const origin of origins) expect(await rust("marks", origin)).toEqual(json(userRowMarks(origin as never) ?? null));
});

type Row = [id: string, role: string, content: string, blocks: unknown, parent?: string | null];
function thread(rows: Row[], resends: Array<[string, string]> = []) {
  return newDb((db) => {
    rows.forEach(([id, role, content, blocks, parent], i) =>
      db.run("INSERT INTO messages (id, session_key, role, content, blocks, sort_order, parent_id) VALUES (?, 's', ?, ?, ?, ?, ?)", [id, role, content, blocks === null ? null : typeof blocks === "string" ? blocks : JSON.stringify(blocks), i, parent ?? null]));
    for (const [message, copy] of resends) db.run("INSERT INTO resend_counts VALUES ('s', ?, ?)", [message, copy]);
  });
}

const nudge = [{ kind: "goal-nudge", attempt: 1 }];
const hook = [{ kind: "hook-nudge", attempt: 1 }];
const wakeMark = [{ kind: "process-exit", processId: "p", wake: true }];
const THREADS: Array<{ rows: Row[]; resends?: Array<[string, string]> }> = [
  { rows: [] },
  { rows: [["u1", "user", "go", null], ["a1", "assistant", "done", null, "u1"]] },
  { rows: [["u1", "user", "go", null], ["u2", "user", "again", hook], ["u3", "user", "more", hook], ["n", "user", "goal", nudge]] },
  { rows: [["u1", "user", "continua", hook]] },
  { rows: [["u1", "user", "continua", hook], ["a1", "assistant", "⚠️ cut short", [{ kind: "error", text: "cut short" }], "u1"]] },
  { rows: [["u1", "user", "continua", hook], ["a1", "assistant", "⚠️ boom", [{ kind: "error", cause: "x" }], "u1"]] },
  { rows: [["u1", "user", "continua", hook], ["a1", "assistant", "an answer", null, "u1"]] },
  { rows: [["u1", "user", "go", null], ["u2", "user", "resume", null], ["a2", "assistant", "x", [{ kind: "ripreso" }], "u2"], ["u3", "user", "h", hook]] },
  { rows: [["u1", "user", "exit", wakeMark], ["a1", "assistant", "ok", null], ["n", "user", "nudge", nudge]] },
  { rows: [["u1", "user", "exit", wakeMark], ["s", "user", "steer", [{ kind: "steered" }]]] },
  { rows: [["u1", "user", "exit", wakeMark], ["s", "user", "steer", [{ kind: "steered", byAgent: true }]]] },
  { rows: [["w", "user", "exit", wakeMark], ["c", "user", "exit", null], ["cc", "user", "exit", null]], resends: [["w", "c"], ["c", "cc"]] },
  { rows: [["u1", "user", "retry", [{ kind: "goal-nudge", byPerson: true }]], ["a1", "assistant", "x", [{ kind: "goal-stop" }]]] },
  // An outside event opens a new round of the hook chain (HOOKS-04); a continuation does not.
  ...[
    [{ kind: "subagent-result", results: [], wake: true }],
    [{ kind: "subagent-result", results: [] }],
    [{ kind: "process-exit", processId: "p", wake: true }],
    [{ kind: "dispatched-envelope", wake: true }],
    [{ kind: "dispatched-envelope" }],
    [{ kind: "dispatched-envelope", route: { from: { kind: "chat" } } }],
    [{ kind: "dispatched-envelope", byPerson: true }],
    [{ kind: "scheduled-job", jobId: "j", runId: "r" }],
    [{ kind: "agent-message", route: { from: { kind: "chat" } } }],
    [{ kind: "goal-nudge", attempt: 1 }],
    [{ kind: "tool-budget-resume" }],
  ].flatMap((mark) => [null, [{ kind: "ripreso" }]].map((answer) => (
    { rows: [["u1", "user", "h", hook], ["u2", "user", "event", mark], ["a2", "assistant", "x", answer, "u2"]] as Row[] }
  ))),
  { rows: [["u1", "user", "bad", "not json"], ["a1", "assistant", "x", "also not json"]] },
];

test("hook chain, last row, repeated marks and wake rows", async () => {
  for (const { rows, resends } of THREADS) {
    const { path, db } = thread(rows, resends);
    const kinds = [...MACHINE_ROW_KINDS];
    expect(await rust("chain", path, "s", kinds)).toEqual(hookChainLength(db, "s"));
    expect(await rust("lastRow", path, "s", kinds)).toEqual(lastRowIdOf(db, "s"));
    for (const content of [rows.findLast((r) => r[1] === "user")?.[2] ?? "none", "other"]) {
      expect(await rust("repeated", path, "s", content, kinds)).toEqual(json(repeatedRowMarks(db, "s", content) ?? null));
    }
    for (const id of [null, ...rows.map((r) => r[0]), "absent"]) {
      expect([rows, id, await rust("wakeRow", path, "s", id, kinds)]).toEqual([rows, id, answersWakeRow(db, "s", id ?? undefined)]);
    }
  }
  // A database that cannot be read is the ceiling, not an open brake.
  const empty = join(root, "empty.sqlite");
  new Database(empty).close();
  expect(await rust("chain", empty, "s", [])).toEqual(hookChainLength(new Database(empty), "s"));
});

test("a nudge and a result, 12 times over: the total ceiling is the same on both", async () => {
  const result = [{ kind: "subagent-result", results: [], wake: true }];
  const rows: Row[] = [["u", "user", "go", null]];
  const kinds = [...MACHINE_ROW_KINDS];
  const count = async (extra: Row[] = []) => {
    const { path, db } = thread([...rows, ...extra]);
    const got = await rust<number>("chain", path, "s", kinds);
    expect(got).toBe(hookChainLength(db, "s"));
    return got;
  };
  const sent: boolean[] = [];
  for (let i = 0; i < 12; i++) {
    const chain = await count();
    const goes = chain < 3;
    sent.push(goes);
    if (goes) rows.push([`h${i}`, "user", "again", hook]);
    rows.push([`r${i}`, "user", "result", result]);
  }
  expect(sent).toEqual([...Array(10).fill(true), false, false]);
  expect(await count([["p", "user", "carry on", null]])).toBe(0);
  expect(await count([["p", "user", "steer", [{ kind: "steered", byAgent: true }]]])).toBe(10);
  expect(await count([["p", "user", "relayed", [{ kind: "dispatched-envelope", byPerson: true }]]])).toBe(0);
  // Events past one page must not push older continuations out of the total.
  for (let i = 0; i < 60; i++) rows.push([`e${i}`, "user", "result", result]);
  expect(await count()).toBe(10);
});

test("the turn-end hook under its brakes", async () => {
  const base = { sessionKey: "s", subagentChat: false, text: "do the retro", chainLength: 0, turnLastRowId: "a1", endedCleanly: true, pendingAsk: false, goalOwnsTurn: false };
  const inputs = [
    base, { ...base, endedCleanly: false }, { ...base, pendingAsk: true }, { ...base, subagentChat: true }, { ...base, goalOwnsTurn: true },
    { ...base, chainLength: 3 }, { ...base, chainLength: 10 }, { ...base, turnLastRowId: "old" }, { ...base, turnLastRowId: null },
    // What is owed: merged, replaced by the same hook, sent late with no new request.
    { ...base, turnLastRowId: "old", askedBy: { hook: "retro" } }, { ...base, turnLastRowId: "old", text: "file the card", askedBy: { hook: "defer" } },
    { ...base, turnLastRowId: "old", text: "file it now", askedBy: { hook: "defer" } }, { ...base, text: "" }, { ...base, text: "" },
    // Two hooks in one turn end, one entry each; then one of them alone.
    { ...base, turnLastRowId: "old", text: "when\n\ncard", requests: [{ text: "when", askedBy: { hook: "eta", endOfWork: true } }, { text: "card", askedBy: { hook: "defer" } }] },
    { ...base, text: "card now", askedBy: { hook: "defer" } },
  ];
  const { path, db } = thread([["u1", "user", "go", null], ["a1", "assistant", "done", null]]);
  for (const input of inputs) {
    for (const resendFails of [false, true]) {
      const log: unknown[] = [];
      const result = await continueAfterTurnEndHook(input, {
        db,
        resend: async (r) => { log.push({ resend: [r.sessionKey, r.text, r.attempt, r.mark] }); if (resendFails) throw new Error("the chat route answered 409"); },
        log: (l) => log.push({ log: l }),
      });
      expect(await rust("hook", path, input, [...MACHINE_ROW_KINDS], { set: { resendFails } })).toEqual(json([result, log]));
    }
  }
  for (const outcome of ["continued", "tool-budget-resumed", "achieved", "skipped"]) expect(await rust("bought", outcome)).toBe(goalBoughtTurn(outcome));
});

// --- goal loop ---------------------------------------------------------------

test("the body of a continuation is the one the route gets from Bun", async () => {
  for (const [mark, goalId] of [[undefined, "g1"], ["goal-nudge", "g1"], ["ripresa", undefined], ["hook-nudge", undefined]] as const) {
    let sent: unknown;
    const loop = goalContinuationForChatRoute({ ctx: { db: new Database(":memory:") } as never, resolveProvider: () => ({}) as never });
    loop.useRoute(async (req) => { sent = await req.json(); return new Response(null); });
    await loop.resend({ sessionKey: "s", text: "go on", attempt: 2, mark, goalId });
    expect(await rust("body", "s", "go on", 2, mark ?? null, null, goalId ?? null)).toEqual(sent);
  }
});

test("background of a turn and check-in delays", async () => {
  const states = ["none", "running", "wake-queued"] as const;
  for (const state of [null, ...states]) for (const command of states) for (const subagent of states) for (const card of ["none", "running"] as const) {
    for (const has of [false, true]) {
      const provider = state ? { backgroundState: () => state } : { hasBackgroundWork: () => has };
      expect(await rust("background", { state, has, command, subagent, card })).toEqual(backgroundOfTurn(provider, "s", command, subagent, card));
    }
  }
  for (let spent = 0; spent < 6; spent++) expect(await rust("delay", spent)).toBe(goalCheckInDelayMs(spent));
});

type Step = Record<string, any>;

async function bunGoalLoop(db: Database, script: Step[]): Promise<unknown[]> {
  const log: unknown[] = [];
  const set: Record<string, unknown> = {};
  const queue: unknown[] = [];
  let now = 0;
  let timers: Array<{ fn: () => void; id: number }> = [];
  let next = 0;
  const say = (text: string) => (text === TOOL_BUDGET_RESUME_TEXT ? "RESUME" : `NUDGE ${text.includes("Background work")}`);
  const loop = createGoalContinuation({
    db,
    judge: async () => {
      log.push("judge");
      const answer = queue.length ? queue.shift() : "continue";
      if (set.busyAfterJudge) set.busy = true;
      if (typeof answer !== "string") throw new Error("judge down");
      return answer;
    },
    resend: async (r) => {
      log.push({ resend: [r.sessionKey, say(r.text), r.attempt, r.mark ?? null] });
      if (set.resendFails) throw new Error("the chat route answered 409");
    },
    announce: (topicId) => {
      const goal = goals.getActiveGoal(db, topicId);
      log.push({ updated: topicId, goal: goal ? [goal.content, goal.continuations, goal.loopState] : null });
    },
    broadcast: (msg: any) => {
      const { messageId: _id, ...frame } = msg;
      if (frame.content === toolBudgetStopNotice(MAX_ITERATIONS)) { log.push({ restartNotice: "BUDGET" }); return; }
      const content = `STOP ${frame.blocks[0].reason}`;
      log.push({ notice: [frame.sessionKey, content, JSON.stringify(frame.blocks)] }, { ...frame, content, preview: content });
    },
    log: (l) => { if (!l.startsWith("goal-loop: judge call at=")) log.push({ log: l }); },
    isBusy: () => !!set.busy,
    backgroundWork: () => !!set.background,
    wakeQueued: () => !!set.wakeQueued,
    now: () => now,
    setTimer: (fn, ms) => { const t = { fn, id: ++next }; timers.push(t); log.push({ timer: ms }); return t.id; },
    clearTimer: (id) => { if (timers.some((t) => t.id === id)) log.push("clearTimer"); timers = timers.filter((t) => t.id !== id); },
  });
  for (const step of script) {
    Object.assign(set, step.set);
    queue.push(...(step.queue?.judge ?? []));
    now += step.advance ?? 0;
    if (step.turn) log.push({ outcome: await loop(step.turn) });
    else if (step.do === "fire") { timers.shift()?.fn(); await new Promise((r) => setTimeout(r, 5)); }
    else if (step.do === "stop") loop.stopWaiting(step.sessionKey);
  }
  return log;
}

const endOfTurn = (over: object = {}) => ({ sessionKey: "s", topicId: "t1", dispatched: false, end: "end_turn", discarded: false, pendingAsk: false, usedTools: true, lastAssistantText: "did some", ...over });
const budget = endOfTurn({ end: "error", cause: "tool-budget" });
const bg = endOfTurn({ backgroundWork: true });

const LOOPS: Array<[string, boolean, Step[]]> = [
  ["continue, then met", true, [{ turn: endOfTurn() }, { queue: { judge: ["met"] }, turn: endOfTurn() }, { turn: endOfTurn() }]],
  ["blocked until the person writes", true, [{ queue: { judge: ["blocked_on_user"] }, turn: endOfTurn() }, { turn: endOfTurn() }, { turn: endOfTurn({ fromHuman: true }) }]],
  ["stalled after two idle turns", true, [{ turn: endOfTurn({ usedTools: false }) }, { turn: endOfTurn({ usedTools: false }) }, { turn: endOfTurn() }]],
  ["judge down or unreadable", true, [{ queue: { judge: [null, "who knows"] }, turn: endOfTurn() }, { turn: endOfTurn() }, { set: { resendFails: true }, turn: endOfTurn() }]],
  ["tool budget without a goal", false, [{ turn: budget }, { turn: budget }, { turn: budget }, { turn: endOfTurn() }, { turn: { ...budget, pendingAsk: true } }]],
  ["background: check-ins double and pause", true, [
    { turn: bg }, { advance: 1000, turn: bg }, { advance: 1_800_000, do: "fire" }, { turn: bg }, { advance: 3_600_000, do: "fire" },
    { turn: bg }, { advance: 7_200_000, do: "fire" }, { turn: bg }, { turn: { ...bg, fromHuman: true } },
  ]],
  ["busy at the check-in, then the empty wake", true, [{ turn: bg }, { set: { busy: true }, do: "fire" }, { set: { busy: false }, turn: endOfTurn({ discarded: true }) }]],
  ["somebody takes the session while the judge thinks", true, [{ turn: bg }, { set: { busyAfterJudge: true }, do: "fire" }, { set: { busy: false, busyAfterJudge: false }, do: "fire" }]],
  ["a wake promised", true, [{ turn: { ...bg, backgroundWakeOnly: true } }, { set: { wakeQueued: true }, do: "fire" }, { set: { wakeQueued: false }, do: "fire" }]],
  ["failed wake keeps the wait, a person's stop ends it", true, [{ turn: bg }, { turn: { ...bg, end: "error" } }, { turn: { ...bg, end: "cancelled", cause: "watchdog" } }, { do: "stop", sessionKey: "s" }, { do: "fire" }]],
  ["a stopped turn drops the waiting one", true, [{ turn: bg }, { turn: endOfTurn({ end: "cancelled", cause: "user", discarded: true }) }]],
  ["a dispatched turn is the dispatcher's", true, [{ turn: endOfTurn({ dispatched: true }) }]],
];

test.each(LOOPS)("goal loop: %s", async (_name, withGoal, script) => {
  const seed = (db: Database) => {
    if (withGoal) db.run("INSERT INTO topic_goals (id, topic_id, content, status, created_by, created_at) VALUES ('g1', 't1', 'finish', 'active', 'human', 'x')");
  };
  const a = newDb(seed);
  const b = newDb(seed);
  const bun = await bunGoalLoop(a.db, script);
  expect(await rust("goalLoop", b.path, script)).toEqual(json(bun));
  const rows = (db: Database) => stable(db.query("SELECT status, continuations, idle_turns, loop_state, closed_at IS NULL AS open FROM topic_goals").all());
  expect(rows(new Database(b.path))).toEqual(rows(a.db));
});

test("the stop notice texts are the rules' own", () => {
  expect(goalStopNotice({ kind: "stalled" }, "g")).toContain("no tool run");
});

// --- answer relay ------------------------------------------------------------

async function bunRelay(script: Step[]): Promise<unknown[]> {
  const log: unknown[] = [];
  const set: Record<string, any> = { busy: {} };
  const queue: any[] = [];
  const carries: Array<Carry | null> = [];
  let now = 0;
  let timers: Array<{ fn: () => void; id: number; soon: boolean }> = [];
  let next = 0;
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };
  const flush = () => new Promise<void>((r) => real.setTimeout(r, 1));
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    const id = ms === 0 ? -1 : ++next;
    timers.push({ fn, id, soon: ms === 0 });
    if (ms !== 0) log.push({ timer: ms });
    return { id, unref() {} };
  }) as never;
  globalThis.clearTimeout = ((h: { id: number }) => { if (timers.some((t) => t.id === h?.id)) log.push("clearTimer"); timers = timers.filter((t) => t.id !== h?.id); }) as never;
  Date.now = () => now;
  const relay = createAnswerRelay({
    isBusy: (sk) => !!set.busy[sk],
    route: async (req) => {
      log.push({ post: await req.json() });
      const reply = queue.shift() ?? { status: 200 };
      if (reply.throw) throw new Error(reply.throw);
      return reply.status ? new Response(reply.status === 200 ? null : JSON.stringify({ code: reply.code }), { status: reply.status }) : null;
    },
    settle: (o) => log.push({ settle: o.toolCallId }),
    log: (l) => log.push({ log: l }),
  });
  let release: Array<() => void> = [];
  let out: unknown[] = [];
  try {
    for (const step of script) {
      Object.assign(set, step.set);
      queue.push(...(step.queue?.reply ?? []));
      now += step.advance ?? 0;
      const carry = carries[step.carry];
      if (step.do === "enqueue") relay.enqueue({ sessionKey: step.sessionKey, toolCallId: step.id, rowId: null, content: step.content });
      if (step.do === "claim" || step.do === "take") {
        const got = step.do === "claim" ? relay.claim(step.sessionKey, step.id) : relay.takeOwed(step.sessionKey);
        log.push({ carry: got?.answers.map((a) => a.toolCallId) ?? null });
        carries.push(got);
      }
      if (step.do === "started" && carry) carry.turnStarted = true;
      if (step.do === "heard" && carry) relay.heard(carry);
      if (step.do === "notCarried" && carry) relay.notCarried(carry);
      if (step.do === "turnEnd") announceTurnEnded(step.sessionKey);
      if (step.do === "hold") release.push(relay.hold());
      if (step.do === "release") release.pop()?.();
      if (step.do === "dispose") relay.dispose();
      if (step.do === "fire") { const at = timers.findIndex((t) => !t.soon); if (at >= 0) timers.splice(at, 1)[0]!.fn(); }
      await flush();
      for (const t of timers.filter((t) => t.soon)) t.fn();
      timers = timers.filter((t) => !t.soon);
      await flush();
    }
    out = [...log];
  } finally {
    relay.dispose();
    globalThis.setTimeout = real.setTimeout;
    globalThis.clearTimeout = real.clearTimeout;
    Date.now = real.now;
  }
  return out;
}

const owed = (id: string, sessionKey = "s") => ({ do: "enqueue", sessionKey, id, content: `answer ${id}` });
const end = { do: "turnEnd", sessionKey: "s" };

const RELAYS: Array<[string, Step[]]> = [
  ["free session: posted, claimed, heard", [owed("a"), { do: "claim", sessionKey: "s", id: "a" }, { do: "started", carry: 0 }, { do: "heard", carry: 0 }, end, owed("a")]],
  ["busy, then the turn ends", [{ set: { busy: { s: true } } }, owed("a"), owed("a"), owed("b"), end, { set: { busy: {} } }, end]],
  ["refusals: 409 in flight, another, a throw, then the waits double", [
    { queue: { reply: [{ status: 409, code: "stream_in_flight" }, { status: 503 }, { throw: "closed database" }, { status: 409, code: "other" }, { status: null }] } },
    owed("a"), end, end, { do: "fire" }, { advance: 1000 }, { do: "fire" }, { advance: 2000 }, end, { advance: 4000 }, { do: "fire" }, { advance: 8000 }, end,
  ]],
  ["a message takes everything and gives it back", [
    { set: { busy: { s: true } } }, owed("a"), owed("b"), { do: "take", sessionKey: "s" }, { do: "take", sessionKey: "s" }, owed("c"), { do: "notCarried", carry: 0 },
    { do: "take", sessionKey: "s" }, { do: "started", carry: 2 }, { set: { busy: {} } }, end, { do: "heard", carry: 2 }, { advance: 1000 }, end,
  ]],
  ["held, then released", [{ do: "hold" }, owed("a"), owed("b", "z"), { do: "take", sessionKey: "z" }, { do: "release" }, { do: "release" }]],
  ["disposed posts nothing", [{ set: { busy: { s: true } } }, owed("a"), { do: "dispose" }, { set: { busy: {} } }, end, owed("b")]],
];

test.each(RELAYS)("answer relay: %s", async (_name, script) => {
  const bun = await bunRelay(script);
  expect(await rust("relay", script)).toEqual(json(bun));
});

test("first model event and owed answers off a stored call", async () => {
  const names = ["onRetry", "onError", "onText", "onTool", "onDone"];
  const heard: number[] = [];
  let i = 0;
  const handler = onFirstModelEvent(Object.fromEntries(names.map((n) => [n, () => {}])) as Record<string, () => void>, () => heard.push(i));
  for (; i < names.length; i++) handler[names[i]!]!();
  expect(await rust("firstEvent", names)).toEqual(names.map((_, n) => heard.includes(n)));

  const call = { id: "q", answerRelay: "queued", args: { questions: [{ question: "Which?" }] }, userResponse: { kind: "questions", answers: { "Which?": "that" } } };
  for (const [c, sk] of [[call, "s"], [{ ...call, answerRelay: "sent" }, "s"], [{ ...call, id: 3 }, "s"], [call, null], [{ ...call, userResponse: null }, "s"]] as const) {
    const bun = owedAnswerOf(c as never, { sessionKey: sk, rowId: "r" });
    // The message text is another crate's: the fake answers `MESSAGE`.
    expect(await rust("owed", c, sk, "r")).toEqual(bun ? { ...bun, content: "MESSAGE" } : null);
  }
});

// --- saving hold -------------------------------------------------------------

const T0 = Date.parse("2026-12-24T10:00:00Z");
const UNTIL = Date.parse("2026-12-28T00:00:00Z");

async function bunHold(dir: string, script: Step[]): Promise<unknown[]> {
  const log: unknown[] = [];
  const set: Record<string, any> = {};
  let now = 0;
  let next = 0;
  let timers: Array<{ fn: () => void; id: number }> = [];
  let hold: SavingHold | null = null;
  let panelId = "";
  let question = "";
  const file = join(dir, "holds.json");
  const flush = () => new Promise((r) => setTimeout(r, 2));
  for (const step of script) {
    Object.assign(set, step.set);
    now += step.advance ?? 0;
    if (step.set?.until !== undefined) {
      writeFileSync(join(dir, "budgets.json"), JSON.stringify({ risparmio: { until: new Date(set.until).toISOString() }, projects: { Games: { match: ["-tmp-games"], priority: "bassa", label: "Games" } } }));
      resetBudgetsCacheForTests();
    }
    const sk = step.sessionKey;
    if (step.do === "boot") {
      hold?.dispose();
      timers = [];
      hold = createSavingHold({
        file,
        now: () => now,
        folderOf: () => set.folder ?? null,
        storeUserRow: (_s, text, key) => { if (set.noStore) return null; log.push({ user: [text, key] }); return `row-${++next}`; },
        paintPanel: (_s, call) => { if (set.noPanel) return null; log.push({ panel: call }); panelId = call.id; question = (call.args as any).questions[0].question; return "panel-row"; },
        settlePanel: (_s, _p, answer) => { log.push({ settle: answer }); },
        resend: async (s, body) => { log.push({ send: [s, body] }); },
        log: (l) => log.push({ log: l }),
        setTimer: (fn, ms) => { const t = { fn, id: ++next }; timers.push(t); log.push({ timer: ms }); return t.id; },
        clearTimer: (id) => { if (timers.some((t) => t.id === id)) log.push("clearTimer"); timers = timers.filter((t) => t.id !== id); },
      });
      continue;
    }
    if (!hold) continue;
    // Bun sends inside the call and answers after; the sends are logged first on both sides.
    if (step.do === "intercept") { const v = hold.intercept({ sessionKey: sk, text: step.text, body: step.body }); await flush(); log.push(v); }
    if (step.do === "answer") { const v = hold.answer(sk, panelId, { [question]: step.said }); await flush(); log.push({ answer: v }); }
    if (step.do === "fire") timers.shift()?.fn();
    if (step.do === "peek") log.push({ peek: ((p) => (p ? [p.state, p.held] : null))(hold.peek(sk)) });
    if (step.do === "file") log.push({ file: existsSync(file) ? readFileSync(file, "utf8") : null });
    await flush();
  }
  hold?.dispose();
  return log;
}

const boot = { do: "boot" };
const typed = (text: string, key = "k1", sessionKey = "s") => ({ do: "intercept", sessionKey, text, body: { sessionKey, messages: [{ role: "user", content: text }], origin: "composer", clientMessageId: key } });
const peek = { do: "peek", sessionKey: "s" };
const fileNow = { do: "file" };
const click = (said: unknown) => ({ do: "answer", sessionKey: "s", said });
const phase = (over: object = {}) => ({ set: { folder: "/tmp/games", until: UNTIL, ...over }, advance: T0 });

const HOLDS: Array<[string, Step[]]> = [
  ["held, proceeds once, stays unlocked", [phase(), boot, typed("hi"), peek, fileNow, click("Procedi"), click("Procedi"), typed("more", "k2"), peek, fileNow]],
  ["typed confirm word releases", [phase(), boot, typed("procedi"), typed("procedi", "k2"), peek]],
  ["later, then the phase ends", [phase(), boot, typed("one"), click("Lascia per dopo il reset"), typed("two", "k2"), { do: "fire" }, fileNow, { advance: UNTIL - T0 + 1 }, { do: "fire" }, fileNow, peek]],
  ["unanswered panel ends with the phase", [phase(), boot, typed("one"), { advance: UNTIL - T0 }, { do: "fire" }, peek]],
  ["cap of five", [phase(), boot, ...[1, 2, 3, 4, 5, 6, 7].map((i) => typed(`m${i}`, `k${i}`)), peek, fileNow, click("Procedi")]],
  ["survives a restart", [phase(), boot, typed("one"), boot, peek, click("Procedi"), fileNow]],
  ["deadline past at boot", [phase(), boot, typed("one"), { advance: UNTIL }, boot, { do: "fire" }, peek]],
  ["fail open", [phase({ noStore: true }), boot, typed("x"), { set: { noStore: false, noPanel: true } }, typed("y", "  "), peek, fileNow]],
  ["not held", [phase({ folder: "/tmp/work" }), boot, typed("x"), { set: { folder: "/tmp/games" }, advance: UNTIL }, typed("y"), click("boh")]],
];

test.each(HOLDS)("saving hold: %s", async (name, script) => {
  const dirs = [mkdtempSync(join(root, "hold-")), mkdtempSync(join(root, "hold-"))] as const;
  process.env.USAGE_HUB_BUDGETS = join(dirs[0], "budgets.json");
  resetBudgetsCacheForTests();
  const bun = await bunHold(dirs[0], script);
  const got = await rust("hold", join(dirs[1], "holds.json"), script);
  expect([name, stable(got)]).toEqual([name, stable(json(bun))]);
});

test("the unreadable state file starts empty on both", async () => {
  const dirs = [mkdtempSync(join(root, "hold-")), mkdtempSync(join(root, "hold-"))] as const;
  for (const dir of dirs) writeFileSync(join(dir, "holds.json"), "{ nope");
  const script = [phase(), boot, peek];
  process.env.USAGE_HUB_BUDGETS = join(dirs[0], "budgets.json");
  const bun = await bunHold(dirs[0], script);
  const got = await rust<unknown[]>("hold", join(dirs[1], "holds.json"), script);
  // The parser's own words differ.
  const heads = (log: unknown[]) => log.map((e: any) => (e?.log ? e.log.split(":")[0] : e));
  expect(heads(got)).toEqual(heads(json(bun)));
});

// --- sub-agent wakes ---------------------------------------------------------

const result = (agentId: string, over: object = {}) => ({ agentId, name: `child ${agentId}`, turn: 1, status: "completed", text: "all done", model: null, agentType: null, durationMs: 0, cwd: "/tmp", branch: null, partial: false, ...over });

const RESULTS = [
  result("a"), result("b", { status: "failed", reason: { code: "exit-code", exitCode: 2 }, text: "", branch: 'feat/"x"<y>' }),
  result("c", { status: "failed", reason: { code: "api-error", detail: 'over <limit> "now"' }, partial: true, text: "half\nway", model: "m1", agentType: "t", durationMs: null }),
  result("d", { status: "stopped", reason: { code: "machine-cut" } }), result("e", { turn: 2, text: "Nothing new here." }), result("f", { turn: 2, text: "messaggio arretrato, già gestito" }),
  result("g", { text: "shall I go on?) " }), result("h", { stoppedByParent: true }), result("i", { text: "x".repeat(8001) }), result("j", { turn: 3, text: "stalemate reached" }),
];

test("urgency, no news, envelope and card", async () => {
  for (const r of RESULTS) {
    expect(await rust("urgent", r)).toBe(wakes.isUrgentResult(r as never));
    expect(await rust("noNews", r)).toEqual([wakes.isNoNewsReply(r as never), wakes.resultWakesParent(r as never)]);
    expect(await rust("card", r)).toEqual(json(wakes.subagentResultCard(r as never)));
  }
  for (const set of [[RESULTS[0]!], RESULTS]) {
    const bodies = set.map((r) => formatSubAgentExitBody({ outcome: r as never, childId: r.agentId }, "en"));
    expect(await rust("wakeText", set, bodies)).toBe(subagentWakeText(set as never));
  }
});

async function bunWake(script: Step[]): Promise<unknown[]> {
  const log: unknown[] = [];
  const set: Record<string, any> = {};
  const queue: Record<string, any[]> = { reply: [], busy: [] };
  const wake = wakes.createSubagentWake({
    route: async (req) => {
      log.push({ post: await req.json() });
      const reply = queue.reply!.shift() ?? { status: 200 };
      if (reply.throw) throw new Error(reply.throw);
      return reply.status ? new Response(reply.status === 409 ? JSON.stringify({ code: reply.code }) : null, { status: reply.status }) : null;
    },
    isBusy: () => queue.busy!.shift() === true,
    canWake: (_sk, launch) => {
      if (set.waits > 0) { set.waits--; return "wait"; }
      return set.canWake?.[launch!.subagentId!] ?? "wake";
    },
    pausedProject: () => (set.paused ? "p1" : null),
    log: (l) => log.push({ log: l }),
    debounceMs: 1,
    pollMs: 1,
    busyRetryMs: 1,
  });
  for (const step of script) {
    Object.assign(set, step.set);
    for (const [k, v] of Object.entries(step.queue ?? {})) queue[k]!.push(...(v as unknown[]));
    if (step.do === "request") {
      wake.request({
        parentSessionKey: step.parent,
        result: step.result,
        rowWritten: step.rowWritten,
        writeRow: () => { if (set.rowFails === step.id) throw new Error("disk full"); log.push({ row: step.id }); },
        settle: () => log.push({ settle: step.id }),
        noteRowWritten: () => log.push({ noted: step.id }),
      });
    }
    if (step.do === "rows") wake.writeQueuedAsRows(step.parent);
    if (step.do === "resume") await releaseHeld("p1");
    if (step.do === "idle") await wake.idle();
  }
  return log;
}

let ids = 0;
const ask1 = (r: { agentId: string }, over: object = {}) => ({ do: "request", parent: "p", id: ++ids, result: r, ...over });
const idle = { do: "idle" };
const [A, B] = [RESULTS[0]!, RESULTS[1]!];

const WAKES: Array<[string, Step[]]> = [
  ["two results, one wake", [ask1(A), ask1(B), ask1(A), idle, ask1(A), idle]],
  ["409 in flight puts it back", [{ queue: { reply: [{ status: 409, code: "stream_in_flight" }] } }, ask1(A), idle]],
  ["a refusal writes the row", [{ queue: { reply: [{ status: 500 }, { status: 409, code: "x" }, { status: null }] } }, ask1(A), idle, ask1(B), idle, ask1(RESULTS[2]!), idle]],
  ["the route throws", [{ queue: { reply: [{ throw: "boom" }] } }, ask1(A), idle, ask1(A), idle]],
  ["busy parent", [{ queue: { busy: [true, true] } }, ask1(A), idle]],
  ["never wake this one", [{ set: { canWake: { a: "row" } } }, ask1(A), ask1(B), idle]],
  ["the parent's own stop is a row", [ask1(RESULTS[7]!), ask1(A), idle]],
  ["no news adds no turn", [ask1(RESULTS[4]!), idle]],
  ["a held provider: the card now, the turn later", [{ set: { waits: 2 } }, ask1(A), idle]],
  ["a row that cannot be written is asked again", [{ set: { rowFails: 901, canWake: { a: "row" } } }, ask1(A, { id: 901 }), idle, { set: { rowFails: 0 } }, ask1(A), idle]],
  ["already a row", [ask1(A, { rowWritten: true }), ask1(B), idle]],
  ["paused project, then Continua", [{ set: { paused: true } }, ask1(A), idle, ask1(B), idle, { set: { paused: false } }, { do: "resume" }, idle]],
];

test.each(WAKES)("sub-agent wake: %s", async (_name, script) => {
  const bun = await bunWake(script);
  const bodies = Object.fromEntries(RESULTS.map((r) => [r.agentId, formatSubAgentExitBody({ outcome: r as never, childId: r.agentId }, "en")]));
  const got = await rust<any[]>("wake", [{ set: { bodies } }, ...script.flatMap((s) => (s.do === "resume" ? [{ ...s, parent: "p" }] : [s]))]);
  expect(got.filter((e) => !e.held)).toEqual(json(bun));
});
