/**
 * The Bun side of the scripted world of `src/testing/flow.rs`: the same board
 * in memory and the same answers, each call written down under the same name.
 * The engines other cards own are replaced with spies for the length of the test.
 */
import { spawn } from "node:child_process";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { spyOn } from "bun:test";
import * as ciPhaseModule from "../../../server/routes/tasks-ci-phase";
import * as ciRerunModule from "../../../server/routes/tasks-ci-rerun";
import * as reviewSweepModule from "../../../server/routes/tasks-review-sweep";
import * as gateModule from "../../../server/services/checks-gate";
import * as cardEvidence from "../../../server/services/ci-card-evidence";
import * as ciEvidence from "../../../server/services/ci-evidence";
import * as freeGate from "../../../server/services/free-gate";
import * as sessionToken from "../../../server/lib/session-token";
import * as mainCi from "../../../server/services/main-ci-watch";
import * as askRules from "../../../server/services/review-ask-classifier";
import * as checks from "../../../server/services/review-checks";
import * as brakes from "../../../server/services/review-checks-brakes";
import * as scheduled from "../../../server/services/scheduled-review";
import * as sense from "../../../server/services/scheduled-review-sense";
import * as staleNote from "../../../server/services/stale-checks-note";
import * as bounceCap from "../../../server/services/tasks/review-bounce";
import * as visualOk from "../../../server/services/visual-ok-gate";
import * as workflow from "../../../server/services/board-workflow";

export type Json = any;

const DRIVER = process.env.TOPICS_LANDING_DRIVER_FLOW ?? join(import.meta.dir, "../target/debug/driver_flow");

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --manifest-path native/server-landing/Cargo.toml --bin driver_flow`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<{ done: (line: string) => void; fail: (e: Error) => void }> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.done(line));
  child.on("exit", (code) => { for (const w of waiting.splice(0)) w.fail(new Error(`the driver stopped (${code})`)); });
  return {
    ask: async (input: Json): Promise<Json> => JSON.parse(await new Promise<string>((done, fail) => {
      waiting.push({ done, fail });
      child.stdin!.write(`${JSON.stringify(input)}\n`);
    })),
    stop: () => void child.stdin!.end(),
  };
}

const SCHEMA = `
CREATE TABLE tasks (id TEXT PRIMARY KEY, archived INTEGER, claude_task_id TEXT, human_ask_by TEXT, description TEXT, ai_review_reminded_at TEXT, prior_commit TEXT, landing_witnessed INTEGER, ai_review_person_commit TEXT, created_source TEXT,
  text TEXT, status TEXT, project_id TEXT, auto_merge_intent TEXT, delivery_branch TEXT, delivery_commit TEXT, checks_json TEXT, land_intent_at TEXT, updated_at TEXT, review_wait_key TEXT, review_wait_until TEXT);
CREATE TABLE card_step_log (card_id TEXT, step TEXT, owner TEXT, actor TEXT, quote TEXT, at TEXT);
CREATE TABLE card_holds (card_id TEXT PRIMARY KEY, held_by TEXT, quote TEXT, held_at TEXT);
CREATE TABLE card_step_owners (card_id TEXT, step TEXT, owner TEXT, PRIMARY KEY (card_id, step));
CREATE TABLE board_step_owners (project_id TEXT, step TEXT, owner TEXT, updated_at TEXT, PRIMARY KEY (project_id, step));
CREATE TABLE card_review_oks (card_id TEXT PRIMARY KEY, commit_sha TEXT, at TEXT);
CREATE TABLE pending_deliveries (task_id TEXT PRIMARY KEY, pathname TEXT, body_json TEXT, commit_sha TEXT, created_at TEXT, rounds INTEGER NOT NULL DEFAULT 0);
CREATE TABLE scheduled_review_judgments (at INTEGER);
CREATE TABLE scheduled_review_outcomes (task_id TEXT, commit_sha TEXT, outcome TEXT, reason TEXT, at TEXT);
`;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? null));

export class World {
  calls: Json[] = [];
  task: Json;
  comments: Json[];
  children: Json[];
  db = new Database(":memory:");
  later: Array<() => void> = [];
  private used = new Map<string, number>();
  readonly answers: Json;

  constructor(script: Json) {
    this.task = clone(script.task);
    this.comments = clone(script.comments ?? []);
    this.children = clone(script.children ?? []);
    this.answers = script.answers ?? {};
    this.db.exec(SCHEMA);
    // The two columns of `tasks` Bun writes by hand are the board's in Rust: said as calls.
    const run = this.db.run.bind(this.db);
    this.db.run = ((sql: string, params?: any[]) => {
      if (sql.includes("ai_review_person_commit = ?")) this.log("reviewPerson", params![1], params![0]);
      if (sql.includes("ai_review_reminded_at = ?")) this.log("stampPass", params![1]);
      return run(sql, params as never);
    }) as typeof this.db.run;
    this.db.run("INSERT INTO tasks (id, archived) VALUES (?, 0)", [this.task.id]);
    for (const [column, value] of Object.entries(script.rows ?? {})) this.db.run(`UPDATE tasks SET ${column} = ? WHERE id = ?`, [value as string, this.task.id]);
  }

  log(...call: Json[]): void { this.calls.push(clone(call)); }

  answer(name: string): Json {
    const list: Json[] = this.answers[name] ?? [];
    if (!Array.isArray(list) || !list.length) return null;
    const at = this.used.get(name) ?? 0;
    this.used.set(name, at + 1);
    return list[at] !== undefined ? list[at] : list[list.length - 1];
  }

  thrown(name: string): Json {
    const out = this.answer(name);
    if (out && typeof out === "object" && typeof out.throw === "string") throw new Error(out.throw);
    return out;
  }

  yes(name: string): boolean { return this.answer(name) === true; }

  private do(...call: Json[]): void {
    this.log(...call);
    this.thrown(call[0]);
  }

  private mine(id: string): boolean { return id === this.task.id; }

  svc = () => ({
    get: (id: string) => (this.mine(id) && !this.answers.gone ? clone({ task: this.task, comments: this.comments, children: this.children }) : undefined),
    update: (a: Json) => {
      if (a.patch.humanAsk !== undefined) {
        this.do("ask", a.taskId, a.patch.humanAsk);
        this.task.humanAsk = a.patch.humanAsk;
      } else {
        this.do("update", a.taskId, a.patch.status, a.statusReason ?? null);
        if (!this.yes("refuseMove")) this.task.status = a.patch.status;
      }
      return clone(this.task);
    },
    addComment: (a: Json) => {
      this.log("comment", a.taskId, a.kind ?? null, a.content, a.replaces ?? null, !!a.once);
      if (this.answers.commentThrows && a.content.includes(this.answers.commentThrows)) throw new Error("comment refused");
      this.comments.push({ author: a.author, kind: a.kind ?? "comment", content: a.content, createdAt: "2026-01-02T00:00:00.000Z" });
    },
    agentBarred: () => false, setDeliveryBranch: () => {},
    setLandIntent: (a: Json) => { this.do("intent", a.taskId, a.who); this.task.landIntent = a.who; },
    settleLanded: (a: Json) => {
      this.do("settle", a.taskId, a.reason);
      if (!this.children.some((c) => c.status !== "done")) Object.assign(this.task, { status: "done", landingState: "landed" });
      return clone(this.task);
    },
    reviewDecision: (a: Json) => { this.do("approve", a.taskId, a.by); this.task.status = "done"; return clone(this.task); },
    clearChecksCommit: (id: string) => { this.do("clearChecksCommit", id); this.task.checksCommit = null; },
    recordChecks: (a: Json) => {
      const runs = a.runs ? a.runs.map((r: Json) => [r.name, r.ok, r.tail]) : null;
      this.do("recordChecks", a.taskId, a.state ?? null, a.commit ?? null, runs, a.progress ? { ...a.progress, ...(a.progress.steps ? { steps: a.progress.steps.map((s: Json) => (s.since === undefined ? { ...s } : { ...s, since: true })) } : {}) } : null, a.ci ?? null);
      this.task.checksState = a.state ?? null;
      this.task.checksCommit = a.commit ?? null;
      if (a.runs) this.task.checks = clone(a.runs);
      this.task.checksProgress = a.progress ?? null;
      return clone(this.task);
    },
    getBoardSettings: () => {
      if (this.answers.noSettings) throw new Error("no settings");
      return clone({ reviewChecks: [], dispatchAutoMerge: false, dispatchModel: null, ...(this.answers.settings ?? {}) });
    },
    list: () => [clone(this.task)],
    clearStaleChecksRuns: () => [],
  });

  attempts = {
    list: (id: string) => (id ? clone(this.answers.attempts ?? []) : []),
    finish: (id: string, a: Json) => this.do("finishAttempt", id, a.state, a.commit ?? null, a.error),
  };

  dispatcher = () => (this.answers.noDispatcher ? undefined : {
    resume: async (id: string, message: string) => this.do("resume", id, message),
    onEnterTodo: (_p: string, id: string) => this.log("enterTodo", id),
    onLeaveTodo: (id: string) => this.log("leaveTodo", id),
    onBlockerDone: (id: string) => this.log("blockerDone", id),
  });

  broadcast = (msg: Json) => this.log("broadcast", msg.type, msg.task?.status ?? null);

  autoMerge = () => ({
    tryMerge: async (taskId: string, title: string, d: Json) => {
      this.log("tryMerge", taskId, title, d.branch, d.commit, !!d.noRealign);
      if (d.beforeMerge) this.log("beforeMerge", await d.beforeMerge(d.commit));
      return clone(this.thrown("merge"));
    },
    buildClient: async (repo: string) => {
      this.log("buildClient", repo);
      const out = this.thrown("build");
      return { code: out?.code ?? 0, stderr: out?.stderr ?? "", stdout: "", artifact: out?.artifact };
    },
    landRepoPath: () => this.answer("repoPath"),
    landedPullRequestProof: async (taskId: string, sha: string) => { this.log("prProof", taskId, sha); return this.thrown("prProof"); },
  });

  opts = (): Json => ({
    autoMerge: this.answers.noAutoMerge ? undefined : this.autoMerge(),
    ...(this.answers.streams ? { hasLiveTurn: (key: string) => this.answers.streams.includes(key) } : {}),
    killAgentTree: async (key: string) => this.log("killTree", key),
    abortTurn: async (key: string, cause: string) => this.log("abortTurn", key, cause),
    stopCardProcesses: (id: string) => this.do("stopProcesses", id),
    markLandPending: (id: string) => this.do("markPending", id),
    teardownPreview: async (id: string) => this.do("teardownPreview", id),
    stampLanding: async (id: string, verdict: string) => this.do("stampLanding", id, verdict),
    confirmLandedOnMain: async (repo: string, commit: string) => { this.log("confirm", repo, commit); const v = this.thrown("confirm"); return typeof v === "boolean" ? v : null; },
    // Absent = there: the real question needs a repository, which this world has not.
    workOnMain: async () => {
        const said = this.answer("workThere");
        return said === false ? "gone" : said === "unclear" ? "unclear" : "there";
      },
    alreadyLandedProof: async (repo: string, id: string, commit: string) => { this.log("alreadyProof", repo, id, commit); return this.thrown("alreadyProof"); },
    branchOutsideMain: async (repo: string, branch: string, commit: string) => { this.log("outside", repo, branch, commit); return this.thrown("outside"); },
    deliveryFiles: async () => this.answer("files"),
    deliveryReferenced: async () => [],
    ...(this.answers.liveTurns ? { liveTurnCount: () => this.answer("liveTurns") } : {}),
    ...(this.answers.noCheckoutDoor ? {} : { taskCheckoutRef: async () => { const v = this.thrown("checkout"); return v?.cwd ? { cwd: v.cwd, commit: v.commit ?? null } : null; } }),
    ownCommitFiles: async () => this.thrown("ownFiles"),
    releaseAfterLand: (repo: string, commit: string) => this.log("releaseAfterLand", repo, commit),
    releaseMain: async (repo: string, commit: string | null) => { this.log("releaseMain", repo, commit); return this.thrown("release") ?? "off"; },
    pushMainAfterLand: async (repo: string) => {
      this.log("pushMain", repo);
      const reason = this.thrown("push");
      return typeof reason === "string" ? { ok: false, reason } : { ok: true, pushed: 1 };
    },
    mergeQueueMode: async () => this.answer("queue") ?? "unknown",
    mainCiPort: async () => ({}),
    ...(this.answers.realign ? {
      realignForChecks: async (id: string) => {
        this.log("realign", id);
        const v = this.thrown("realign");
        return v.ok ? { ok: true, note: v.note, commit: v.commit } : { ok: false, reason: v.reason ?? "", unmeasured: !!v.unmeasured, kept: !!v.kept };
      },
    } : {}),
    commitsSince: async () => this.answer("commitsSince"),
    integrationRepo: async () => this.answer("integrationRepo"),
    checksMemoryFloor: undefined,
    supersedeEarlierRounds: async (a: Json) => this.log("supersede", a.taskId),
    ciEvidence: this.answers.ci ? async (input: Json) => {
      const answer = this.answer("ci");
      this.log("ciEvidence", input.sha);
      input.onCiWait({ prUrl: "pr" });
      if (answer?.throw) throw new Error(answer.throw);
      return input.checks.map((c: Json) => (answer === "green" ? rowFor(c, []) : answer === "red" ? rowFor(c, [c.cmd]) : notMeasured(c, "deadline", { transient: true })));
    } : undefined,
    freeGateVerifier: this.answers.freeGate ? {} : undefined,
  });

  core = (): Json => ({
    opts: this.opts(), svc: this.svc(), attempts: this.attempts, db: this.db, broadcastToAll: this.broadcast, dispatcher: this.dispatcher(),
    broadcastToTopicSubscribers: (topic: string, msg: Json) => this.log("broadcastTopic", topic, msg),
    ctx: {
      db: this.db,
      activeStreams: new Map([["topic:abcd", { messageId: "m1" }]]),
      getMessageById: () => { const id = this.answer("toolCall"); return id ? { toolCalls: [{ status: "running", id }] } : { toolCalls: [] }; },
    },
  });

  late = (): Json => ({
    reapAfterLand: async (id: string, outcome: string) => this.do("reap", id, outcome),
    sweepRemoteDelivery: async (_p: string, id: string, comment: string, o: Json) => this.do("sweepRemote", id, comment, o.cwd, o.landed ?? null),
    capturaConsegna: async (id: string) => this.do("capture", id),
    checksRunning: () => this.answer("running") ?? 0,
    cancelChecks: () => true,
    runChecksGate: async () => null,
    tasksRouter: async (req: Request, _url: URL, pathname: string) => {
      this.log("patch", pathname, await req.json(), [...req.headers.keys()].map((h) => (h === "content-type" ? "Content-Type" : h)).sort((a, b) => (a === "Content-Type" ? -1 : b === "Content-Type" ? 1 : 0)));
      return new Response(null, { status: 200 });
    },
  });
}

const rowFor = (c: Json, red: string[]) => {
  const ok = !red.includes(c.cmd);
  return { name: c.name, cmd: c.cmd, ok, code: ok ? 0 : 1, ms: 0, timedOut: false, tail: ok ? "ok" : "(fail) x" };
};
const notMeasured = (c: Json, reason: string, o?: Json) => ({ name: c.name, cmd: c.cmd, ok: false, code: 97, ms: 0, timedOut: false, notMeasured: true, ...(o?.transient ? { transient: true } : {}), tail: reason });

/** The world of the case under way: the spies read it. */
let current: World;
export const setWorld = (w: World) => { current = w; };

/** Every engine of another card answers from the script. Restore with `mock.restore()`. */
export function installSpies(): void {
  const w = () => current;
  const spy = (module: object, name: string, impl: (...args: any[]) => unknown) => spyOn(module as any, name as never).mockImplementation(impl as never);
  spy(workflow, "readWorkflowRules", () => ({ personPaths: [], reviewerCovers: [], reviewerModels: [], scheduledReviewMinutes: 0, ...(w().answers.rules ?? {}) }));
  spy(visualOk, "sightOkHoldOf", async () => w().thrown("sight"));
  spy(visualOk, "sightDelegationFor", () => undefined);
  spy(visualOk, "sightDelegatedNow", () => w().yes("delegated"));
  spy(mainCi, "mainRedStop", async () => w().thrown("redStop"));
  spy(ciPhaseModule, "createCiPhase", () => ({
    landThenMeasure: () => null,
    enterCiPhase: (_p: string, id: string, o: Json) => { const taken = w().yes("ciEnter"); if (taken) w().log("ciEnter", id, !!o?.force, !!o?.recheck); return taken; },
    pending: () => w().answer("ciPending") ?? [],
    boardCiMode: () => w().answers.boardMode ?? "off",
    bounceRed: async (_p: string, id: string) => { w().log("bounceRed", id); return w().yes("bounced"); },
    afterDelivery: async (_p: string, id: string) => w().log("afterDelivery", id),
    bounceWithReason: (_p: string, id: string, reason: string, o: Json) => { w().log("bounce", id, reason, o.as); return true; },
    returnToCiPhase: async (_p: string, id: string) => w().log("returnToCi", id),
    redCommentOf: () => null,
    sweepAfterLand: async () => w().log("sweepAfterLand"),
  }));
  spy(reviewSweepModule, "createReviewSweep", (deps: Json) => ({
    unmeasuredInReview: () => w().yes("unmeasured"),
    remeasureInReview: async (t: Json) => w().log("remeasure", t.id),
    // The real probe answers "no" for a decided land already in flight; Rust asks that before its own probe.
    probeConflict: async (t: Json) => !(t.landIntent && deps.landInFlight(t.projectId, t.id)) && w().yes("conflictProbe"),
    isMeasuring: () => w().yes("measuring"),
    hasFreeSlot: () => w().yes("freeSlot"),
  }));
  spy(reviewSweepModule, "orderForSweep", (rows: Json[]) => rows);
  spy(ciRerunModule, "createCiRerunAsk", () => async (t: Json) => w().log("ciRerun", t.id));
  spy(staleNote, "createStaleChecksNoter", () => (id: string) => w().log("staleChecks", id));
  spy(bounceCap, "isHeldByBounceCap", (d: string | null) => !!d?.includes("BOUNCE-CAP"));
  spy(brakes, "memoryBrakeHolds", () => w().yes("memoryBrake"));
  spy(askRules, "openQuestionOf", (ask: string | null) => ask ?? null);
  spy(askRules, "askIsAgentsOwn", (_ask: string, by: string) => by === "agent");
  spy(askRules, "classifyAsk", async () => w().answer("askClass") ?? "person");
  spy(askRules, "technicalAskNote", (q: string) => `note: ${q}`);
  spy(scheduled, "scheduledReviewDue", () => w().yes("due"));
  spy(scheduled, "reviewScheduled", async (card: Json, deps: Json) => {
    w().log("review", card.id, !!card.sentBackOnCommit, !!card.judgedCommit, !!card.boardHasBar);
    for (const door of (w().answers.doors?.[0] ?? []) as string[]) {
      let out: Json = null;
      // `clear` is only ever asked for a card with a delivery.
      if (door === "clear" && !card.deliveryCommit) continue;
      if (door === "close") out = deps.close(card, "proof");
      else if (door === "closeWithProof") out = deps.closeWithProof(card, "proof");
      else if (door === "sense") out = await deps.sense(card, [], undefined);
      else if (door === "land") out = await deps.land(card);
      else if (door === "clear") deps.clear(card, "ok");
      w().log("door", door, out);
    }
    return w().thrown("outcome") ?? "skipped";
  });
  spy(sense, "deliveryDiff", async () => w().answer("diff"));
  spy(sense, "splitDiff", () => w().answer("pieces"));
  spy(sense, "diffIsClipped", () => w().yes("clipped"));
  spy(sense, "buildSensePrompt", () => "prompt");
  spy(sense, "runSense", async () => w().thrown("sense"));
  spy(sense, "senseModelFor", () => "model");
  spy(gateModule, "createChecksGate", () => ({
    forget: (id: string) => w().log("gateForget", id),
    isRunning: () => w().yes("gateRunning"),
    verdictFor: () => (w().yes("gateVerdict") ? {} : null),
    runningCount: () => w().answer("running") ?? 0,
    cancel: (id: string) => { w().log("gateCancel", id); return true; },
    leg: async (id: string, o: Json) => {
      const world = w();
      world.log("leg", id, o.commit);
      if (world.yes("legPending")) return { pending: true };
      try {
        return await o.run({ release: () => world.log("laneRelease"), signal: new AbortController().signal });
      } catch (err) {
        if (err instanceof gateModule.ChecksInterruptedError) return { interrupted: true };
        throw err;
      }
    },
  }));
  spy(checks, "runReviewChecks", async (list: Json[], o: Json) => {
    w().log("run", list.map((c) => c.cmd), o.commit);
    if (w().yes("runSwaps")) throw new gateModule.ChecksInterruptedError("swap");
    const red: string[] = w().answer("red") ?? [];
    return list.map((c, i) => { o.onStep?.(i, "running"); o.onStep?.(i, "queued"); const row = rowFor(c, red); o.onProgress?.(row, i); return row; });
  });
  spy(checks, "ownReviewChecks", () => w().answer("ownChecks") ?? []);
  spy(checks, "hasTouchedTests", () => w().yes("touched"));
  spy(checks, "isMacOnlyDiff", () => w().yes("macOnly"));
  spy(checks, "checksVerdict", (runs: Json[], expected: number) =>
    runs.length === expected && runs.every((r) => r.ok) ? "pass" : runs.some((r) => !r.ok && !r.notMeasured && !r.timedOut) ? "fail" : "unknown");
  spy(checks, "unmeasuredDelegatedToQueue", () => w().yes("delegate"));
  spy(checks, "formatChecksComment", (runs: Json[], o: Json) => `comment ${o?.commit ?? "-"} ${runs.map((r) => `${r.cmd}:${r.ok}`).join(",")}`);
  spy(checks, "formatChecksThreadSummary", (runs: Json[]) => `summary ${runs.map((r) => `${r.cmd}:${r.ok}`).join(",")}`);
  spy(checks, "formatChecksWait", (a: Json) => `wait ${a.done === null ? "None" : `Some(${a.done})`}/${a.total}`);
  spy(brakes, "reviewChecksStopping", () => w().yes("stopping"));
  spy(brakes, "throwIfStopping", () => {
    if (w().yes("stopping")) throw new gateModule.ChecksInterruptedError();
    if (w().yes("aborted")) throw new gateModule.ChecksInterruptedError("cancelled");
  });
  spy(brakes, "swapInterruptedDelivery", () => w().yes("swapInterrupted"));
  spy(brakes, "deliveryInterruptionCount", () => w().answer("interruptions") ?? 0);
  spy(brakes, "forgetDelivery", (id: string) => w().log("brakesForget", id));
  spy(ciEvidence, "ciNotMeasured", notMeasured);
  spy(ciEvidence, "ciRemeasurable", (rows: Json[]) => rows.some((r) => r.transient) && rows.every((r) => r.ok || r.notMeasured));
  spy(ciEvidence, "ciRowOfThisHead", (row: Json) => row);
  spy(cardEvidence, "attachCardEvidence", async (a: Json) => w().log("attachEvidence", a.taskId, a.at.sha));
  spy(freeGate, "gateFreeDelivery", async () => w().answer("freeGate"));
  spy(sessionToken, "mintSessionToken", (_home: string, session: string) => `token-of-${session}`);
}
