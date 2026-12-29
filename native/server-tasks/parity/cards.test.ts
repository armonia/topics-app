/**
 * The "cards" area: the services around one card, Bun against Rust on the same
 * inputs and the same seeded rows.
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { freshDb, PID } from "../../../server/services/tasks-test-db";
import { createCardLiveWeights } from "../../../server/lib/card-live-weight";
import * as registry from "../../../server/lib/card-outcome-registry";
import { createToldStore, dropStale, factsOf, landProblem, mergeFacts, newsIn } from "../../../server/lib/card-outcome-news";
import { cardOutcome, cardOutcomeText, createCardOutcomeWake } from "../../../server/services/card-outcome-wake";
import { configureChannelOriginCards } from "../../../server/lib/channel-origin-cards";
import { recordTurnEnd, recordTurnStart, resetTurnEndRegistry } from "../../../server/providers/turn-end-registry";
import { approvalComment, approvalsInAnswer, cleanApproveTaskIds } from "../../../server/lib/chat-card-approval";
import { resolveTaskIdRef } from "../../../server/lib/task-id-prefix";
import { checkStage, readOwnWorkflowRules, readWorkflowRules, writeWorkflowRules } from "../../../server/services/board-workflow";
import { WORKFLOW_COLUMNS } from "../../../shared/workflow";
import { confirmCardOrigin } from "../../../server/services/card-origin-notice";
import { cardOwnBranchesOf } from "../../../server/services/card-own-branches";
import { mergedOnGithub, mergeQueueHold, parseCardPullRequest, queuedOnGithub, readCardPullRequest } from "../../../server/services/card-pull-request";
import { createPublishCardBranch } from "../../../server/services/publish-card-branch";
import { publishedByOrigin } from "../../../server/services/publish-delivery-branch";
import { cardAttemptCap, cardCapQuestion, cardCostCapCents, stopCardsOverCap } from "../../../server/services/card-spend-cap";
import { sweepStuckCards } from "../../../server/services/stuck-card";
import { releaseWakingTasks } from "../../../server/services/tasks-wake";
import { taskIdleDays, transcriptMtime } from "../../../server/services/worktree-task-idle";
import { taskOfWorktree } from "../../../server/services/worktree-task-of";
import { createWorktreeOfTask } from "../../../server/services/task-worktree";
import { isNodeCard } from "../../../server/lib/node-card";
import { discardWorktree, worktreeRepoOf } from "../../../server/lib/worktree-discard";
import { claudeTranscriptPath } from "../../../server/lib/claude-transcript-path";
import { outcomeOf, startRust, twins, type Request } from "./harness";

const NOW = "2026-07-09T10:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const root = realpathSync(mkdtempSync(join(tmpdir(), "cards-parity-")));
let driver: ReturnType<typeof startRust>;
beforeAll(() => { driver = startRust(); });
afterAll(() => { driver?.stop(); rmSync(root, { recursive: true, force: true }); });

interface Said { value: unknown; calls: any[] } // allow-any: recorded calls of either side
async function rust(name: string, args: Record<string, unknown>, db?: string): Promise<Said> {
  const reply = await driver.ask({ fn: `cards.${name}`, args, db, now: NOW } as Request);
  if (reply.err) throw new Error(`${reply.err.code}: ${reply.err.message}`);
  return reply.ok as Said;
}
async function rustOutcome(name: string, args: Record<string, unknown>, db?: string) {
  const reply = await driver.ask({ fn: `cards.${name}`, args, db });
  return reply.err ? { err: reply.err } : { ok: (reply.ok as Said).value };
}
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? null)) as T;
/** Rust text is valid UTF-8: an emoji cut in half by a truncation reads U+FFFD there. */
const wellFormed = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? null), (_k, x) => (typeof x === "string" ? x.toWellFormed() : x)) as T;

function seed(): Database {
  const db = freshDb();
  for (const column of ["session_key TEXT", "name TEXT", "icon TEXT", "worktree_id TEXT"]) db.run(`ALTER TABLE topics ADD COLUMN ${column}`);
  db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT NOT NULL, content TEXT, blocks TEXT, partial INTEGER, timestamp TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, parent_id TEXT, branch_index INTEGER)`);
  db.run(`CREATE TABLE claude_code_sessions (session_key TEXT PRIMARY KEY, claude_session_id TEXT)`);
  db.run(`CREATE TABLE card_outcome_told (session_key TEXT NOT NULL, task_id TEXT NOT NULL, facts TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (session_key, task_id))`);
  db.run(`CREATE TABLE board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, reviewer_covers TEXT, updated_at TEXT NOT NULL)`);
  return db;
}
function card(db: Database, id: string, over: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = { id, project_id: PID, text: `card ${id}`, status: "todo", created_at: NOW, updated_at: NOW, ...over };
  const keys = Object.keys(row);
  db.run(`INSERT INTO tasks (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`, keys.map((k) => row[k]) as never[]);
}

/** A board service that answers from `answers` and records the writes, as the Rust driver does. */
function canned(answers: { threads?: Record<string, any>; list?: any[]; refuse?: string[] } = {}) { // allow-any: canned cards
  const calls: any[] = []; // allow-any: recorded calls
  const svc = {
    get: (id: string) => answers.threads?.[id] ?? null,
    list: ({ status }: { status?: string }) => (answers.list ?? []).filter((c) => c.status === status),
    update: (a: any) => { // allow-any: the service's arguments
      calls.push(plain({ update: a.taskId, actor: a.actor, by: a.by, projectId: a.projectId ?? null, patch: a.patch, statusReason: a.statusReason }));
      if (answers.refuse?.includes(a.taskId)) throw new Error("refused");
      return { id: a.taskId };
    },
    addComment: (a: any) => { // allow-any: the service's arguments
      calls.push(plain({ comment: a.taskId, author: a.author, content: a.content, kind: a.kind ?? null, once: a.once, replaces: a.replaces }));
      return {};
    },
  };
  return { svc: svc as never, calls };
}
const serviceCalls = (said: Said) => said.calls.filter((c) => "update" in c || "comment" in c);

describe("live weights and registry", () => {
  test("the ledger answers the same through a life of readings", async () => {
    const sample = (taskId: string, memMB: number, cpuPct: number | null, pids: number[] = []) => ({ taskId, memMB, cpuPct, pids });
    const ops: Array<Record<string, unknown> & { op: string; now: number }> = [
      { op: "cost", now: 0, cores: 16 },
      { op: "record", now: 1_000, samples: [sample("a", 500.4, 2, [10, 11]), sample("b", 100, null), sample("", 1, 1), sample("c", -1, 1)], disk: { 10: 1000, 11: 5000 } },
      { op: "noteCost", now: 1_000, cpuMs: 20 },
      { op: "record", now: 11_000, samples: [sample("a", 300, 5, [10, 11])], disk: { 10: 3000, 11: 9001 } },
      { op: "noteCost", now: 11_000, cpuMs: 41 },
      { op: "noteCheck", now: 11_000, taskId: "a", mb: 700.6 },
      { op: "noteCheck", now: 11_000, taskId: "a", mb: 100 },
      { op: "record", now: 11_500, readAt: 12_000, samples: [sample("a", 900, null)], disk: {} },
      { op: "record", now: 12_500, readAt: 12_000, samples: [], disk: {} },
      { op: "get", now: 12_000, taskId: "a" },
      { op: "get", now: 12_000 + 121_000, taskId: "a" },
      { op: "peak", now: 12_000, taskId: "b" },
      { op: "peak", now: 12_000, taskId: "a", min: 9 },
      { op: "list", now: 12_000 },
      { op: "checkTrees", now: 12_000 },
      { op: "noteCheck", now: 12_000, taskId: "a", mb: null },
      { op: "cost", now: 12_000, cores: 16 },
      { op: "record", now: 800_000, samples: [], disk: {} },
      { op: "peak", now: 800_000, taskId: "b" },
    ];
    let now = 0;
    let disk: Record<string, number> = {};
    const ledger = createCardLiveWeights({ now: () => now, diskBytes: (pid) => disk[pid] ?? null });
    const bun = ops.map((op: any) => { // allow-any: the scripted operation
      now = op.now;
      switch (op.op) {
        case "record": disk = op.disk; ledger.record(op.samples, op.readAt); return null;
        case "get": return ledger.get(op.taskId);
        case "list": return ledger.list();
        case "peak": return ledger.lastPeakMB(op.taskId, op.min);
        case "noteCheck": ledger.noteCheckTree(op.taskId, op.mb); return [ledger.checkTreeMB(op.taskId), ledger.checkPeakMB(op.taskId)];
        case "checkTrees": return ledger.checkTrees();
        case "noteCost": ledger.noteCost(op.cpuMs); return null;
        default: return ledger.cost(op.cores);
      }
    });
    expect((await rust("live_weight", { ops })).value).toEqual(plain(bun));
  });

  test("the outcome registry covers and forgets the same cards", async () => {
    const day = 24 * 60 * 60_000;
    const ops = [
      { op: "queued", s: "s", c: "0123456789ab", at: 0 }, { op: "awaits", s: "s", at: 1 },
      { op: "names", s: "s", text: "card 01234567 is done", pending: 100, grace: 10, at: 50 },
      { op: "names", s: "s", text: "nothing", pending: 100, grace: 10, at: 50 },
      { op: "queued", s: "s", c: "0123456789ab", at: 40 }, { op: "names", s: "s", text: "0123456789ab", pending: 100, grace: 10, at: 120 },
      { op: "queued", s: "s", c: "x", at: 0 }, { op: "delivered", s: "s", c: "x", at: 5 }, { op: "names", s: "s", text: "x", pending: 100, grace: 10, at: 16 },
      { op: "forget", s: "s", c: "x", at: 0 }, { op: "awaits", s: "s", at: 1 },
      { op: "open", s: "t", c: "a", at: 0 }, { op: "awaits", s: "t", at: day }, { op: "awaits", s: "t", at: day + 1 },
      { op: "open", s: "t", c: "b", at: 0 }, { op: "closed", s: "t", c: "b", at: 0 }, { op: "awaits", s: "t", at: 0 },
    ];
    registry._resetCardOutcomeRegistry();
    const bun = ops.map((o: any) => { // allow-any: the scripted operation
      switch (o.op) {
        case "queued": registry.noteCardOutcomeQueued(o.s, o.c, o.at); return null;
        case "delivered": registry.noteCardOutcomeDelivered(o.s, o.c, o.at); return null;
        case "forget": registry.forgetCardOutcome(o.s, o.c); return null;
        case "names": return registry.textNamesNotedCard(o.s, o.text, { maxPendingMs: o.pending, deliveredGraceMs: o.grace }, o.at);
        case "open": registry.noteCardOpen(o.s, o.c, o.at); return null;
        case "closed": registry.noteCardClosed(o.s, o.c); return null;
        default: return registry.sessionAwaitsCardOutcome(o.s, o.at);
      }
    });
    registry._resetCardOutcomeRegistry();
    expect((await rust("registry", { ops })).value).toEqual(bun);
  });
});

const comment = (author: string, content: string, kind = "comment", messageId: string | null = null) => ({ author, content, kind, messageId });
const frame = (over: Record<string, unknown> = {}) => ({
  id: "card-1", text: "Fix  the\n<thing> \"now\"", status: "in_progress", dispatchState: "working", openerTopicId: "topic-a",
  deliveryBranch: null, checksState: null, updatedAt: NOW, recentComments: [], ...over,
});
const frames = [
  frame(),
  frame({ status: "review", deliveryBranch: "topics/x", checksState: "pass", recentComments: [comment("agent", "\n  Shipped it <b>.\nMore")] }),
  frame({ status: "review", checksState: "fail", deliveryCommit: "abc", humanAsk: ` Quale ${"x".repeat(700)} `, recentComments: [comment("agent:topic-a", "mine"), comment("user", "u"), comment("agent:b", "é".repeat(300), "delivery", "m1")] }),
  frame({ status: "review", recentComments: [comment("agent", "done", "delivery"), comment("system", "Land NON riuscito: conflitto\nriga due", "service")] }),
  frame({ status: "in_progress", recentComments: [comment("system", `La card in conflitto con main ${"😀".repeat(400)}`)] }),
  frame({ status: "done", dispatchState: null }),
  frame({ status: "todo", dispatchState: "failed" }),
  frame({ status: "backlog", dispatchState: null }),
];

describe("card outcomes", () => {
  test("the text, the facts and the hashes of what a chat is told", async () => {
    for (const f of frames) {
      for (const outcome of ["review", "done", "failed", "land_failed"] as const) {
        const said = (await rust("outcome_text", { frame: f, outcome })).value;
        expect(said).toEqual(wellFormed([cardOutcomeText(f as never, outcome), cardOutcome(f as never)]));
        expect((await rust("facts", { frame: f, outcome })).value).toEqual(wellFormed([factsOf(f as never, outcome), landProblem(f as never)]));
      }
    }
    // `Bun.hash` is stored in the table: every length class must agree.
    const texts = [...Array.from({ length: 200 }, (_, i) => "abcdefghij".repeat(20).slice(0, i)), "é😀".repeat(100), "x".repeat(1000)];
    expect((await rust("hashes", { texts })).value).toEqual(texts.map((t) => Bun.hash(t).toString(36)));
  });

  test("what is news, what is merged and what goes stale", async () => {
    const cases = [
      { told: [], facts: [], outcome: "review", entered: true, sentBack: false },
      { told: ["commit:a"], facts: ["commit:b"], outcome: "review", entered: false, sentBack: false },
      { told: ["ask:1", "red:a", "land:x", "delivery:m:1", "done"], facts: ["delivery:m:2", "commit:b"], outcome: "review", entered: true, sentBack: true },
      { told: ["delivery:m:1", "commit:a", "owed:review"], facts: ["delivery:m:1"], outcome: "review", entered: false, sentBack: true },
      { told: ["failed", "commit:a"], facts: ["done"], outcome: "done", entered: true, sentBack: false },
    ] as const;
    for (const c of cases) {
      const dropped = new Set<string>(c.told);
      const changed = dropStale(dropped, c.outcome, c.sentBack);
      expect((await rust("news", { ...c })).value).toEqual([
        newsIn(new Set(c.told), [...c.facts], c.outcome, c.entered), mergeFacts([...c.told], [...c.facts]), changed, [...dropped],
      ]);
    }
  });

  const scripts: Record<string, { posts: number; steps: unknown[]; answers?: Record<string, unknown> }> = {
    "one message per card, a repeat says nothing": { posts: 1, steps: [{ observe: frames[0] }, { observe: frames[1] }, { observe: frames[1] }, { drain: true }, { observe: frames[1] }, { drain: true }] },
    "back to work and in review again": { posts: 2, steps: [{ observe: frames[0] }, { observe: frames[1] }, { drain: true }, { observe: frame({ status: "todo", dispatchState: null }) }, { observe: frames[1] }, { drain: true }] },
    "two cards go out in one batch": { posts: 1, steps: [{ observe: frames[1] }, { observe: frame({ id: "card-2", status: "done" }) }, { drain: true }] },
    "a chat that cannot take a turn": { posts: 0, steps: [{ observe: frames[1] }, { drain: true }], answers: { can_wake: "row" } },
    "a card refused at send time is left out": { posts: 0, steps: [{ observe: frames[1] }, { drain: true }], answers: { can_wake: { "card-1": "row" } } },
    "no opener, nobody": { posts: 0, steps: [{ observe: frame({ openerTopicId: null, status: "review" }) }, { drain: true }] },
    "an old row seen first after a restart": { posts: 0, steps: [{ observe: frame({ status: "review", updatedAt: "2020-01-01T00:00:00.000Z" }) }, { drain: true }] },
    "a land retry with a new commit wakes nobody again": { posts: 1, steps: [{ observe: frame({ status: "review", deliveryCommit: "a" }) }, { drain: true }, { observe: frame({ status: "review", deliveryCommit: "b", landIntent: "human" }) }, { drain: true }] },
    "a refused route forgets the card": { posts: 1, steps: [{ observe: frames[1] }, { drain: true }], answers: { post_chat: 500 } },
    "a land that failed": { posts: 1, steps: [{ observe: frames[0] }, { observe: frames[4] }, { drain: true }] },
  };
  for (const [name, script] of Object.entries(scripts)) {
    test(name, async () => {
      registry._resetCardOutcomeRegistry();
      const db = twins(seed());
      const posted: unknown[] = [];
      const answers = script.answers ?? {};
      const canWake = (_sk: string, launch?: { taskId?: string }) => {
        const v = answers.can_wake as string | Record<string, string> | undefined;
        return ((typeof v === "string" ? v : v?.[launch?.taskId ?? ""]) ?? "wake") as "wake" | "wait" | "row";
      };
      const wake = createCardOutcomeWake({
        pollMs: 5, busyRetryMs: 5, debounceMs: 10, told: createToldStore(db.bun), now: () => NOW_MS,
        isBusy: () => false, sessionKeyOfTopic: (id) => `session:${id}`, canWake,
        route: async (req) => { posted.push(await req.json()); return new Response("data: [DONE]\n\n", { status: (answers.post_chat as number) ?? 200 }); },
      });
      for (const step of script.steps as Array<{ observe?: unknown }>) {
        if (step.observe) wake.observe(step.observe as never);
        else await wake.idle();
      }
      expect(posted.length).toBe(script.posts);
      const said = await rust("wake", { steps: script.steps, answers, now: NOW }, db.rustPath);
      expect(said.calls.filter((c) => "chat" in c).map((c) => c.chat)).toEqual(wellFormed(posted));
      const told = (side: "bun" | "rust") => (db.dump(side).card_outcome_told as Array<Record<string, unknown>>).map(({ updated_at, ...r }) => r);
      expect(told("rust")).toEqual(told("bun"));
      db.close();
      registry._resetCardOutcomeRegistry();
    });
  }
});

describe("channel cards, approvals, ids", () => {
  function channelSeed() {
    const db = seed();
    db.run(`INSERT INTO topics (id, session_key, icon) VALUES ('chan', 'sk-chan', 'Telegram'), ('plain', 'sk-plain', NULL)`);
    card(db, "t1", { status: "todo", origin_topic_id: "chan" });
    card(db, "t2", { status: "backlog", origin_topic_id: "chan", created_by_topic_id: "plain" });
    card(db, "t3", { status: "todo", origin_topic_id: "chan", created_by_topic_id: "chan" });
    card(db, "t4", { status: "in_progress", origin_topic_id: "chan" });
    card(db, "t5", { status: "todo", origin_topic_id: "plain" });
    return db;
  }
  test("a channel chat's turn moves and annotates the same cards", async () => {
    for (const [sessionKey, end, detail, refuse] of [["sk-chan", "error", "boom\n\n  at  x " + "y".repeat(500), []], ["sk-plain", "error", "boom", []], ["nope", "done", null, []], ["sk-chan", "done", "x", ["t1"]]] as const) {
      const db = twins(channelSeed());
      resetTurnEndRegistry();
      const bun = canned({ refuse: [...refuse] });
      const off = configureChannelOriginCards(db.bun, bun.svc);
      recordTurnStart(sessionKey, "turn");
      recordTurnEnd(sessionKey, { end, detail: detail ?? undefined } as never);
      off();
      const service = { refuse };
      // The hooks must really have fired on Bun's side, or both sides agree on nothing.
      if (sessionKey === "sk-chan") expect(bun.calls.length).toBeGreaterThan(0);
      const started = serviceCalls(await rust("channel_start", { sessionKey, service }, db.rustPath));
      const ended = serviceCalls(await rust("channel_end", { sessionKey, end, detail, service }, db.rustPath));
      expect(plain([...started, ...ended]).map((c: any) => { delete c.statusReason; return c; })).toEqual(bun.calls); // allow-any: recorded call
      db.close();
    }
    resetTurnEndRegistry();
  });

  test("approvals given by answering a question", async () => {
    const q = (question: string, options: unknown[]) => ({ question, options });
    const args = { questions: [
      q("Land?", [{ label: "Yes", approve_task_ids: ["a", " a ", "b", 3, ""] }, { label: "No" }]),
      q("Which? " + "z".repeat(300), [{ label: "One", approve_task_ids: ["c"] }, { label: "Two", approve_task_ids: ["a", "d"] }]),
      q("Unanswered", [{ label: "x", approve_task_ids: ["e"] }]), { question: 3, options: [] },
    ] };
    const answers = { Land: "no", "Land?": "Yes", ["Which? " + "z".repeat(300)]: "One, Two" };
    const ids = Array.from({ length: 30 }, (_, i) => `id${i % 25}`);
    for (const [input, chatTitle] of [[args, "A chat " + "t".repeat(90)], [JSON.stringify(args), null], ["not json", ""], [null, null]] as const) {
      const found = approvalsInAnswer(input, answers);
      expect((await rust("approvals", { args: input, answers_given: answers, chatTitle, ids })).value)
        .toEqual([cleanApproveTaskIds(ids), found, found.map((a) => approvalComment(a, chatTitle))]);
    }
  });

  test("a short id names one card, several or none", async () => {
    const source = seed();
    card(source, "abcdefgh-1", { created_at: "2026-01-01T00:00:00.000Z" });
    card(source, "abcdefgh-2", { status: "done" });
    card(source, "zz_%yyyyy-1");
    card(source, "zzxxyyyyy-9", { project_id: "other" });
    const db = twins(source);
    for (const [ref, projectId] of [["abcdefgh", undefined], ["abcdefgh-1", PID], ["zz_%yyyy", undefined], ["zzxxyyyy", PID], ["short", undefined], ["qqqqqqqqqq", PID]] as const) {
      const bun = resolveTaskIdRef(db.bun, ref, projectId);
      expect((await rust("task_id_ref", { ref, projectId }, db.rustPath)).value).toEqual(bun);
    }
    db.close();
  });
});

describe("workflow rules", () => {
  test("reads, writes and refuses the same, and leaves the same rows", async () => {
    const db = twins(seed());
    const writes: Array<[string, Record<string, unknown>]> = [
      ["*", { ciPhase: true, reviewerCovers: ["Decision", "decision", "money"] }],
      ["p", { personPaths: [{ pattern: " a/** " }, { pattern: "b", why: "because" }], scheduledReviewMinutes: 60 }],
      ["p", { reviewerModels: { primary: "m-1", fallback: "" } }],
      ["p", { scheduledReviewMinutes: 5 }], ["p", { ciPhase: "after" }], ["p", { personPaths: [{ pattern: "" }] }], ["p", { personPaths: "x" }],
      ["p", { reviewerModels: { primary: "bad model" } }], ["p", { reviewerCovers: [1] }], ["*", { reviewerCovers: null }], ["*", { ciPhase: null }],
      ["p", { personPaths: null, ciPhase: null, reviewerModels: null }], ["", {}],
    ];
    for (const [scope, patch] of writes) {
      const bun = outcomeOf(() => writeWorkflowRules(db.bun, scope, patch as never, NOW));
      const said = await rustOutcome("workflow_write", { scope, patch, now: NOW }, db.rustPath);
      expect(said.err?.message).toBe(bun.err?.message);
      expect(db.dump("rust").board_workflow_rules).toEqual(db.dump("bun").board_workflow_rules);
      for (const read of ["p", "*", "none"]) {
        expect((await rustOutcome("workflow_read", { scope: read }, db.rustPath)).ok).toEqual(plain(readWorkflowRules(db.bun, read)));
        expect((await rustOutcome("workflow_own", { scope: read }, db.rustPath)).ok).toEqual(plain(readOwnWorkflowRules(db.bun, read)));
      }
    }
    for (const paths of ["{", "[{\"pattern\":1}]"]) {
      for (const side of [db.bun, new Database(db.rustPath)]) side.run("INSERT OR REPLACE INTO board_workflow_rules (scope, person_paths, updated_at) VALUES ('p', ?, 'x')", [paths]);
      const bun = outcomeOf(() => readWorkflowRules(db.bun, "p"));
      expect((await rustOutcome("workflow_read", { scope: "p" }, db.rustPath)).err?.message).toBe(bun.err!.message);
    }
    db.close();
  });

  test("a column is checked against the status", async () => {
    for (const stage of ["ci", "review", "todo", "nope"]) {
      for (const status of [undefined, "review", "done"]) {
        expect((await rust("check_stage", { stage, status })).value).toEqual(checkStage(WORKFLOW_COLUMNS, stage, status));
      }
    }
  });
});

describe("the line in the origin chat and the card's branches", () => {
  test("the same row, frame and activity", async () => {
    for (const title of ["  A   title\n", "t".repeat(200), ""]) {
      const source = seed();
      source.run(`INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES ('m1', 'sk', 'user', 'hi', 'x', 3), ('m2', 'sk', 'user', 'yo', 'x', 3)`);
      const db = twins(source);
      const input = { taskId: "t1", projectId: PID, title, createdBy: "agent", sessionKey: "sk", topicId: "topic" };
      const broadcast: any[] = []; // allow-any: frames
      const activity: unknown[] = [];
      const bun = confirmCardOrigin({ db: db.bun, broadcast: (m) => broadcast.push(m), recordActivity: (e) => activity.push(e) }, input);
      const said = await rust("origin", { input }, db.rustPath);
      expect(said.value).toBe(bun);
      const row = db.bun.query("SELECT * FROM messages WHERE role = 'assistant'").get() as Record<string, unknown>;
      const [message, frameSaid, entry] = said.calls;
      expect({ ...message.message, id: row.id, timestamp: row.timestamp }).toEqual(row);
      expect({ ...frameSaid.broadcast, messageId: row.id }).toEqual(broadcast[0]);
      expect(entry.activity).toEqual(plain(activity[0]));
      db.close();
    }
  });

  test("own branches, without repeats", async () => {
    const sessions: Record<string, string> = { a: "sk-a", c: "sk-a" };
    const children: Record<string, Array<string | null>> = { "sk-a": ["child", null, "d1"] };
    const card = { deliveryBranch: "d1", priorBranch: "", pastDeliveryBranches: ["d0", "d1"], assignedTopicId: "a", chatId: "c" };
    const attempts = ["x", null, "d0"];
    for (const c of [card, {}, null]) {
      const bun = cardOwnBranchesOf({
        getTask: () => c, attemptBranches: () => attempts, worktreeBranch: () => "wt",
        sessionKeyOfTopic: (id) => sessions[id], childBranchesOf: (k) => children[k] ?? [],
      }, "t");
      expect((await rust("branches", { card: c, attempts, worktree: "wt", sessions, children })).value).toEqual(bun);
    }
  });
});

const removed = (reason: string | null, createdAt = "2026-07-09T09:00:00Z") => ({ __typename: "RemovedFromMergeQueueEvent", reason, createdAt });
const pulls: Array<Record<string, unknown> | null> = [
  null, {}, { state: "OPEN", number: 4, mergeQueueEntry: { state: "QUEUED" } }, { state: "OPEN", mergeQueueEntry: {} },
  { state: "MERGED", number: 5, mergeCommit: { oid: " abc " }, baseRefName: "main", mergedAt: NOW }, { state: "MERGED", mergeCommit: { oid: "x" }, baseRefName: "other" },
  { state: "weird", baseRefName: "main" }, { state: "CLOSED", number: "7" },
  { state: "OPEN", number: 8, headRefOid: "h1", timelineItems: { nodes: [removed("Failed checks"), { __typename: "PullRequestCommit" }, removed("failed_check"), removed("FAILED - CHECKS")] } },
  { state: "OPEN", number: 9, headRefOid: "h1", timelineItems: { nodes: [removed("manual")] } },
  { state: "OPEN", number: 10, headRefOid: "h1", timelineItems: { nodes: [removed("")] } },
  { state: "OPEN", number: 11, headRefOid: "h1", timelineItems: { nodes: [removed("failed checks"), { __typename: "AddedToMergeQueueEvent" }] } },
];

describe("pull requests", () => {
  test("GitHub's answer is read the same way", async () => {
    for (const raw of pulls) {
      for (const defaultBranch of ["main", null]) {
        const pr = parseCardPullRequest(raw as never, defaultBranch);
        const got = { ok: true as const, value: pr };
        expect((await rust("pr", { pr: raw, defaultBranch })).value).toEqual([pr, queuedOnGithub(got), mergedOnGithub(got)]);
      }
    }
  });

  test("the merge queue holds, puts back once, or says nothing", async () => {
    const rearms = [null, { approvedAt: "2026-07-09T09:30:00Z" }, { approvedAt: "2026-07-09T08:00:00Z" }, { approvedAt: null, forcedAt: "2026-07-09T09:30:00Z" }];
    const reads: Array<Record<string, unknown>> = [...pulls.map((pr) => ({ pr, defaultBranch: "main" })), { error: "offline" }];
    for (const read of reads) {
      for (const rearm of rearms) {
        for (const localTip of ["h1", "h2"]) {
          for (const put of [{ ok: "queued" }, { error: "no".repeat(150) }]) {
            const failedNotForced = JSON.stringify(read).includes('"number":8');
            if (failedNotForced && !rearm?.forcedAt && localTip === "h1") continue; // the landing slice's decision, checked below
            const bun = await mergeQueueHold(
              async () => (read.error ? { ok: false, error: read.error as string } : { ok: true, value: parseCardPullRequest(read.pr as never, "main") }),
              "/repo", "feat", localTip, {}, rearm ? { ...rearm, enqueue: async () => (put.ok ? { ok: true, value: put.ok } : { ok: false, error: put.error! }) } : null,
            );
            const said = await rust("pr_hold", { ...read, rearm, localTip, repo: "/repo", branch: "feat", answers: { enqueue_pull_request: put } });
            expect(said.value).toEqual(plain(bun));
          }
        }
      }
    }
    const decision = { code: "pull-request-red", reason: "r" };
    const said = await rust("pr_hold", { pr: pulls[8], localTip: "h1", repo: "/repo", branch: "feat", rearm: {}, answers: { queue_ejection: decision } });
    expect(said.value).toEqual(decision);
    expect(said.calls).toEqual([{ ejection: { repoPath: "/repo", branch: "feat", number: 8, head: "h1", ejectedAt: "2026-07-09T09:00:00Z", earlierRed: true, retry: true } }]);
  });

  test("the query asked of gh and its failures", async () => {
    const repo = join(root, "remote");
    mkdirSync(repo, { recursive: true });
    Bun.spawnSync(["git", "-C", repo, "init", "-q"], { env: gitEnv({}) });
    Bun.spawnSync(["git", "-C", repo, "remote", "add", "origin", "https://github.com/acme/app.git"], { env: gitEnv({}) });
    const good = JSON.stringify({ data: { repository: { defaultBranchRef: { name: "main" }, pullRequests: { nodes: [pulls[4]] } } } });
    const runs = [{ code: 0, out: good, err: "" }, { code: 1, out: "from out", err: "" }, { code: 4, out: "o", err: ` bad ${"e".repeat(400)}` },
      { code: 0, out: "{}", err: "" }, { code: 0, out: JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }), err: "" }];
    for (const run of runs) {
      const argvs: string[][] = [];
      const bun = await readCardPullRequest(repo, "origin/feat", async (argv) => { argvs.push(argv); return run; });
      const said = await rust("pr_read", { cwd: repo, branch: "origin/feat", answers: { github_repo: { ok: "acme/app" }, run_command: run } });
      expect(said.value).toEqual(plain(bun));
      expect(said.calls.map((c) => c.run)).toEqual(argvs);
    }
    expect((await rust("pr_read", { cwd: repo, branch: "origin/ " })).value).toEqual(await readCardPullRequest(repo, "origin/ "));
  });

  test("publishing the branch of a delivery", async () => {
    const cases = [
      { card: { deliveryCommit: "c", deliveryBranch: null }, ref: { repoPath: "/r", branch: "b" }, outcome: { refusal: null, prUrl: "https://example.test/pull/1" } },
      { card: {}, ref: { repoPath: "/r", branch: "b" }, outcome: { refusal: "refused" } },
      { card: { claudeTaskId: "x" }, ref: { repoPath: "/r", branch: "b" }, outcome: { refusal: "no" } },
      { card: { deliveryBranch: "b" }, ref: null, outcome: {} }, { card: {}, ref: null, outcome: {} }, { card: null, ref: null, outcome: {} },
    ];
    for (const c of cases) {
      const bun = canned();
      const publish = createPublishCardBranch({
        resolveRef: async () => c.ref, card: () => c.card as never, publishModeOf: () => undefined,
        addComment: (bun.svc as { addComment: never }).addComment,
        publish: (async () => c.outcome) as never,
      });
      const value = await publish("t");
      const card = c.card && { id: "t", ...c.card };
      const said = await rust("publish", { taskId: "t", card, answers: { delivery_ref: c.ref, publish_delivery_branch: c.outcome, published_by_origin: !!c.card && publishedByOrigin(c.card as never) } });
      expect(said.value).toEqual(value);
      expect(plain(serviceCalls(said))).toEqual(bun.calls);
    }
  });
});

describe("ceiling, stuck cards, waking", () => {
  test("the settings and the question", async () => {
    const envs = [{}, { TOPICS_CARD_ATTEMPT_CAP: " 0 " }, { TOPICS_CARD_ATTEMPT_CAP: "3.9", TOPICS_CARD_COST_CAP_USD: "30" }, { TOPICS_CARD_ATTEMPT_CAP: "-1", TOPICS_CARD_COST_CAP_USD: "0" },
      { TOPICS_CARD_ATTEMPT_CAP: "0x10", TOPICS_CARD_COST_CAP_USD: "abc" }, { TOPICS_CARD_ATTEMPT_CAP: "inf", TOPICS_CARD_COST_CAP_USD: "1e1" }];
    const base = { attempts: 3, costCents: 500, priorStops: 0, lastCause: "\n CI rossa \naltro", attemptCap: 8, costCapCents: null };
    const inputs = [base, { ...base, costCents: 3000, costCapCents: 3000 }, { ...base, attempts: 16, priorStops: 1, lastCause: null }, { ...base, attempts: 9, priorStops: 1 },
      { ...base, attempts: 500, attemptCap: 0 }, { ...base, attempts: 8, costCapCents: 250, lastCause: "c".repeat(300) }];
    for (const env of envs) {
      for (const input of inputs) {
        expect((await rust("cap_question", { env, input })).value).toEqual([cardAttemptCap(env), cardCostCapCents(env), cardCapQuestion(input)]);
      }
    }
  });

  test("cards over the ceiling go to review with the same words", async () => {
    const ready = [
      { id: "a", projectId: PID, agentCostCents: 10 }, { id: "b", projectId: PID, agentCostCents: 5000, dispatchError: "boom" },
      { id: "c", projectId: PID, agentCostCents: 0 }, { id: "d", projectId: PID, agentCostCents: 0 },
    ];
    const attempts: Record<string, unknown> = { a: [{ error: null, summary: "s1" }, { error: "", summary: "last words" }], b: [], c: [{}], d: { error: "no table" } };
    const threads = { a: { task: {}, comments: [] }, b: { task: {}, comments: [{ author: "system", content: "Tetto della card: prima" }] } };
    const env = { TOPICS_CARD_ATTEMPT_CAP: "2", TOPICS_CARD_COST_CAP_USD: "20" };
    const bun = canned({ threads });
    const events: unknown[] = [];
    const stopped = stopCardsOverCap({
      svc: bun.svc, env, log: () => {}, broadcast: (e) => events.push(e),
      attempts: { list: (id: string) => { const a = attempts[id]; if (!Array.isArray(a)) throw new Error("no table"); return a; } } as never,
    }, ready as never);
    const said = await rust("over_cap", { ready, env, service: { threads }, answers: { attempts_of: attempts } });
    expect(said.value).toEqual([...stopped]);
    const said_calls = plain(serviceCalls(said)).map((c: any) => { if (c.statusReason === undefined) delete c.statusReason; return c; }); // allow-any: recorded call
    expect(said_calls).toEqual(bun.calls);
    expect(said.calls.filter((c) => "broadcast" in c).map((c) => ({ type: c.broadcast.type, id: c.broadcast.task.id }))).toEqual((events as any[]).map((e) => ({ type: e.type, id: e.task.id }))); // allow-any: frames
  });

  test("stuck cards say why, or go back in the queue", async () => {
    const ago = (min: number) => new Date(NOW_MS - min * 60_000).toISOString();
    const machines = [
      { id: "off", name: "Away", kind: "cloud", online: false }, { id: "wake", name: "Sleepy", kind: "cloud", online: false, wakeable: true, slots: 2 },
      { id: "full", name: "Full", kind: "cloud", online: true, slots: 1 }, { id: "free", name: "Free", kind: "cloud", online: true, slots: 9 },
    ];
    const of = (id: string, over: Record<string, unknown> = {}) => ({ id, status: "todo", updatedAt: ago(90), archived: false, ...over });
    const list = [
      of("young", { updatedAt: ago(10) }), of("plain"), of("queued", { queueReason: { kind: "slot", key: "k", params: { ahead: 3 } } }),
      of("legible", { queueReason: { kind: "dependency", key: "k" } }), of("err", { dispatchError: "x" }), of("blank", { dispatchError: "  " }),
      of("off", { machineId: "off" }), of("gone", { machineId: "gone" }), of("full", { machineId: "full" }), of("fullold", { machineId: "full", updatedAt: ago(300) }),
      of("pinned", { machineId: "free", queueReason: { kind: "resource_pressure", key: "k" } }), of("memory", { queueReason: { kind: "resource_floor", key: "board.queue.memory.x" } }),
      of("sleepy", { machineId: "wake" }), of("busy"), of("said"), of("run", { status: "in_progress", inProgressAt: ago(61), updatedAt: ago(1) }),
      of("live", { status: "in_progress", dispatchState: "working" }), of("bad", { updatedAt: "nope" }), of("parked", { dispatchState: "parked" }),
    ];
    const threads = Object.fromEntries(list.map((c) => [c.id, { task: c, comments: c.id === "said" ? [{ kind: "service", content: "Ferma da 70 min: già detto" }] : [] }]));
    const bun = canned({ list, threads });
    const requeued: unknown[] = [];
    const spoke = sweepStuckCards({
      svc: bun.svc, nowMs: NOW_MS, machines: machines as never, loadOf: (id) => (id === "full" ? 1 : 0), busy: (id) => id === "busy",
      requeue: (id, skip, note) => { requeued.push([id, skip, note]); return true; },
    });
    const said = await rust("stuck", { nowMs: NOW_MS, machines, loads: { full: 1 }, busy: ["busy"], service: { list, threads } });
    expect(said.value).toEqual([spoke, requeued]);
    expect(plain(serviceCalls(said)).map((c: any) => { delete c.once; return c; })).toEqual(bun.calls); // allow-any: recorded call
  });

  test("a parked card wakes at its time, a refusal does not stop the others", async () => {
    const source = seed();
    card(source, "w1", { status: "backlog", wake_at: "2026-07-09T09:00:00.000Z" });
    card(source, "w2", { status: "backlog", wake_at: NOW });
    card(source, "w3", { status: "backlog", wake_at: "2027-01-01T00:00:00.000Z" });
    card(source, "w4", { status: "backlog", wake_at: "2026-01-01T00:00:00.000Z", archived: 1 });
    card(source, "w5", { status: "todo", wake_at: NOW });
    const db = twins(source);
    const bun = canned({ refuse: ["w1"] });
    const released = releaseWakingTasks(db.bun, bun.svc, () => new Date(NOW));
    const said = await rust("release_waking", { now: NOW, service: { refuse: ["w1"] } }, db.rustPath);
    expect(said.value).toEqual(released.map((t) => t.id));
    expect(plain(serviceCalls(said))).toEqual(bun.calls);
    db.close();
  });
});

describe("worktrees of cards", () => {
  test("idle days, the card of a worktree and the transcript time", async () => {
    const source = seed();
    source.run(`INSERT INTO topics (id, session_key, worktree_id) VALUES ('tp', 'sk', 'w-topic'), ('empty', 'sk2', 'w-none')`);
    card(source, "a", { assigned_topic_id: "tp", status: "review" });
    card(source, "b", { archived: 1, status: "done" });
    card(source, "c");
    source.run(`INSERT INTO task_comments (id, task_id, content, created_at, kind) VALUES ('1','a','x','2026-07-01T00:00:00.000Z','comment'), ('2','a','x','2026-07-08T00:00:00.000Z','service')`);
    source.run(`INSERT INTO messages (id, session_key, role, content, timestamp) VALUES ('m','sk','user','x','2026-07-03T00:00:00.000Z')`);
    source.run(`INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at, ended_at) VALUES ('at1','b',1,'w-att','failed','2026-07-05T00:00:00.000Z','2026-07-06T00:00:00.000Z'), ('at2','a',1,'w-gone','discarded','2026-07-02T00:00:00.000Z',NULL)`);
    source.run(`INSERT INTO claude_code_sessions VALUES ('sk', 'sess')`);
    const db = twins(source);
    const clock = Date.now;
    Date.now = () => NOW_MS;
    try {
      for (const [taskId, at] of [["a", null], ["a", Date.parse("2026-07-07T00:00:00.000Z")], ["b", null], ["c", null], ["none", null]] as const) {
        const bun = taskIdleDays(db.bun, taskId, () => at);
        const said = await rust("idle_days", { taskId, nowMs: NOW_MS, transcripts: at ? { tp: at } : {} }, db.rustPath);
        expect(said.value).toEqual(bun);
      }
    } finally { Date.now = clock; }
    for (const worktreeId of ["w-topic", "w-att", "w-gone", "w-none", "nope"]) {
      expect((await rust("task_of_worktree", { worktreeId }, db.rustPath)).value).toEqual(taskOfWorktree(db.bun, worktreeId));
    }
    const cwd = join(root, "cwd");
    const transcript = claudeTranscriptPath(cwd, "sess");
    const file = join(root, "transcript.jsonl");
    writeFileSync(file, "x");
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const bunMtime = transcriptMtime({ db: db.bun, getTopicBySessionKey: () => ({}) as never, resolveTopicCwd: () => cwd }, "tp");
    expect(bunMtime).toBe(existsSync(transcript) ? bunMtime : null);
    expect((await rust("transcript_mtime", { topicId: "tp", answers: { transcript_file: { sk: file } } }, db.rustPath)).value).toBe(1_700_000_000_000);
    expect((await rust("transcript_mtime", { topicId: "empty" }, db.rustPath)).value).toBe(null);
    db.close();
  });

  test("the worktree of a card", async () => {
    const tasks: Record<string, unknown> = { topic: { assignedTopicId: "tp", machineId: "far" }, stale: { assignedTopicId: "gone" }, far: { machineId: "far" }, near: { machineId: "me" }, bare: {} };
    const topics: Record<string, string> = { tp: "w1" };
    const worktrees: Record<string, unknown> = { w1: { id: "w1" }, w2: { id: "w2" } };
    const attempts: Record<string, string> = { stale: "w2", far: "w2", near: "w2", bare: "w9", unknown: "w2" };
    for (const attemptsBroken of [false, true]) {
      const of = createWorktreeOfTask({
        task: (id) => tasks[id] as never, topicWorktreeId: (id) => topics[id], worktree: (id) => worktrees[id],
        lastAttemptWorktreeId: (id) => { if (attemptsBroken) throw new Error("x"); return attempts[id]; }, localMachineId: () => "me",
      });
      for (const taskId of [...Object.keys(tasks), "unknown"]) {
        expect((await rust("worktree_of_task", { tasks, topics, worktrees, attempts, local: "me", taskId, attemptsBroken })).value).toEqual(of(taskId) ?? null);
      }
    }
  });

  test("node cards and the delegated delete", async () => {
    const urls: Record<string, string | null> = { far: "http://node.test", me: "http://me.test", bare: "" };
    const store = { upsertLocal: () => ({ id: "me" }), get: (id: string) => ({ baseUrl: urls[id] }) };
    for (const machineId of ["far", "me", "bare", "unknown", null]) {
      expect((await rust("node_card", { machineId, answers: { local_machine_id: "me", machine_base_url: urls } })).value).toBe(isNodeCard(store as never, { machineId }));
    }
    const said = await rust("delegated_delete", { projectId: "p", taskId: "t", answers: {} });
    expect(said.calls).toEqual([{ delete: "/api/boards/p/tasks/t?keepRemote=1" }]);
  });

  test("discarding one worktree leaves the others registered", async () => {
    const git = (cwd: string, ...args: string[]) => {
      const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { env: gitEnv({}) });
      return { code: r.exitCode ?? 1, out: new TextDecoder().decode(r.stdout).trim() };
    };
    const results: unknown[] = [];
    for (const side of ["bun", "rust"] as const) {
      const base = join(root, `discard-${side}`);
      const repo = join(base, "repo");
      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q", "-b", "main");
      git(repo, "commit", "-q", "--allow-empty", "-m", "base");
      mkdirSync(join(base, "real"));
      symlinkSync(join(base, "real"), join(base, "link"));
      for (const name of ["mine", "other", "locked", "real/deep"]) git(repo, "worktree", "add", "-q", "--detach", join(base, name), "main");
      rmSync(join(base, "other"), { recursive: true, force: true });
      git(repo, "worktree", "lock", join(base, "locked"));
      const repoOf = side === "bun" ? worktreeRepoOf(join(base, "mine")) : ((await rust("repo_of", { dir: join(base, "mine") })).value as string);
      const bare = side === "bun" ? worktreeRepoOf(repo) : ((await rust("repo_of", { dir: repo })).value as string | null);
      for (const path of ["mine", "locked", "link/deep"].map((n) => join(base, n))) {
        if (side === "bun") await discardWorktree(async (cwd, args) => ({ code: git(cwd, ...args).code }), repo, path);
        else await rust("discard", { repo, path });
      }
      const listed = git(repo, "worktree", "list", "--porcelain").out.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9).replace(base, ""));
      results.push({ repoOf: repoOf?.replace(base, ""), bare, listed, left: ["mine", "locked", "real/deep"].map((n) => existsSync(join(base, n))) });
    }
    expect(results[1]).toEqual(results[0]);
  });
});
