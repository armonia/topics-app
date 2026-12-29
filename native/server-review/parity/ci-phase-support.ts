/**
 * What `ci-phase.test.ts` needs to run the CI phase of Bun and its Rust
 * translation on the same card: two copies of one seeded database, the real task
 * service on each, and one script that answers every door for both.
 *
 * Side A is `createCiPhase`. Side B is the Rust phase of `driver_ci`, whose ports
 * come back here and call the same TypeScript functions Bun calls. The two queues
 * and the integration measure are replaced on both sides, so a step of a scenario
 * calls the hooks the queue would call.
 */
import { Database } from "bun:sqlite";
import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { normalize, type Answer, type Driver, type Remote } from "./ci-support";

const queueModule = { ...(await import("../../../server/services/integration-queue")) };
const measureModule = { ...(await import("../../../server/services/integration-measure")) };
const faultModule = { ...(await import("../../../server/services/ci-evidence-fault")) };
/** The original: replacing the module reaches the one `ci-card-evidence` exports too. */
export const realAttach = faultModule.attachCardEvidence;

/** The side Bun is running for: the replaced modules read it. */
let bun: Side | null = null;
const here = () => { if (!bun) throw new Error("no Bun side is running"); return bun; };

mock.module("../../../server/services/integration-queue", () => ({
  ...queueModule,
  createIntegrationQueue: (deps: any) => {
    const side = here();
    const rule = deps.landed ? "after" : "before";
    side.hooks[rule] = deps;
    return {
      request: (project: string, task: string) => { side.log.push(["request", rule, project, task]); },
      pending: (project: string) => side.script.pending?.[rule]?.[project] ?? [],
      idle: async (project: string) => { side.log.push(["idle", rule, project]); },
    };
  },
}));
mock.module("../../../server/services/integration-measure", () => ({
  ...measureModule,
  measureIntegration: async (repo: string, cards: Array<{ taskId: string; commit: string }>, checks: unknown) =>
    here().measure(repo, cards.map((c) => [c.taskId, c.commit]), checks),
}));
mock.module("../../../server/services/ci-evidence-fault", () => ({
  ...faultModule,
  attachCardEvidence: (o: any) => {
    const side = here();
    const done = realAttach({ ...o, run: side.run });
    side.background.push(done);
    return done;
  },
}));

const { createCiPhase } = await import("../../../server/routes/tasks-ci-phase");
const { createTaskService } = await import("../../../server/services/tasks");
const { freshDb } = await import("../../../server/routes/tasks-test-support");
const { readWorkflowRules } = await import("../../../server/services/board-workflow");
const { gateAutomationCard } = await import("../../../server/services/card-dedupe");
const red = await import("../../../server/services/red-bounce");
const { formatChecksComment } = await import("../../../server/services/review-checks");
const { failLinesOf } = await import("../../../server/services/same-red-redelivery");
const { personPlace, scheduledReviewCmd } = await import("../../../server/services/auto-land");
const { createStaleChecksNoter } = await import("../../../server/services/stale-checks-note");
const { FRESH_SESSION_NOTE } = await import("../../../shared/task-comment-service");
const sense = await import("../../../server/services/scheduled-review-sense");
const { findQueuedStallAsks, findStalledCards, recordPathEvent, STALL_MINUTES } = await import("../../../server/services/landing-path");
const { newestClaudeId } = await import("../../../server/providers/native/model-catalog");
const { pickPreviewView } = await import("../../../shared/preview-view");
const { isDurablePreviewEvidence } = await import("../../../server/services/preview-own-evidence");
const { selectSpecs } = await import("../../../scripts/check-e2e-touched");

export type Service = ReturnType<typeof createTaskService>;

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-phase-")));
export const scratch = (name: string) => mkdtempSync(join(root, `${name}-`));
export const removeScratch = () => rmSync(root, { recursive: true, force: true });

// ── the seed ────────────────────────────────────────────────────────────────

const template = (() => {
  const db = freshDb();
  db.run("CREATE TABLE board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, reviewer_covers TEXT, updated_at TEXT NOT NULL)");
  db.run("CREATE TABLE activity_log (id TEXT PRIMARY KEY, timestamp TEXT, category TEXT, level TEXT, title TEXT, detail TEXT, entity_type TEXT, entity_id TEXT, actor TEXT, session_key TEXT, metadata TEXT)");
  return db.serialize();
})();

export type Comment = { author: string; content: string; kind?: string; origin?: string; at?: string };
export type CardSeed = { id: string; project?: string; text?: string; comments?: Comment[]; [column: string]: unknown };
export type Seed = {
  /** `ci_phase` as stored: 1 before, 0 off, 2 after; absent = no row at all. */
  rules?: { ci?: 0 | 1 | 2 | null; paths?: string | null; minutes?: number | null; covers?: string[] | null };
  /** By project; `p1` with everything on when absent. */
  boards?: Record<string, { merge?: boolean; ci?: boolean }>;
  cards: CardSeed[];
};

export const CI_ROWS = [{ name: "ok", cmd: "true" }, { name: "unit-ci", cmd: "github-ci:unit" }];

export const AT = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

function seeded(seed: Seed): Uint8Array {
  const db = Database.deserialize(template);
  const svc = createTaskService(db);
  if (seed.rules) {
    const r = seed.rules;
    db.run("INSERT INTO board_workflow_rules (scope, ci_phase, person_paths, scheduled_review_minutes, reviewer_covers, updated_at) VALUES ('*', ?, ?, ?, ?, ?)",
      [r.ci ?? null, r.paths ?? null, r.minutes ?? null, r.covers ? JSON.stringify(r.covers) : null, AT(600)]);
  }
  for (const [project, b] of Object.entries(seed.boards ?? { p1: {} })) {
    svc.updateBoardSettings(project, { dispatchAutoMerge: b.merge ?? true, reviewChecks: b.ci === false ? CI_ROWS.slice(0, 1) : CI_ROWS });
  }
  for (const { id, project = "p1", text = "a card", comments = [], ...columns } of seed.cards) {
    const row: Record<string, unknown> = { id, project_id: project, text, status: "review", created_at: AT(500), updated_at: AT(400), ...columns };
    if (typeof row.assigned_topic_id === "string") db.run("INSERT OR IGNORE INTO topics (id, name) VALUES (?, 'chat')", [row.assigned_topic_id]);
    const names = Object.keys(row);
    db.query(`INSERT INTO tasks (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...(names.map((n) => row[n] ?? null) as any[]));
    comments.forEach((c, i) => {
      db.query("INSERT INTO task_comments (id, task_id, author, content, kind, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(`${id}-c${i}`, id, c.author, c.content, c.kind ?? "comment", c.origin ?? null, c.at ?? AT(300 - i));
    });
  }
  const bytes = db.serialize();
  db.close();
  return bytes;
}

// ── the script and the two sides ────────────────────────────────────────────

export type MainScript = {
  recent?: Array<{ sha: string; subject: string; at: number }> | "throw";
  verdicts?: Record<string, { state: string; failed?: string[]; url?: string | null; failedTests?: string[] } | "throw">;
  /** Which sha of main each commit came in with. */
  enters?: Record<string, string | "throw">;
  quarantine?: string | null | "throw";
};

type Ran = { code: number; out: string };
/** What each door answers, the same for both sides. An absent door is absent for both. */
export type Script = {
  /** `undefined`: the board has no such door. */
  repo?: string | null | "throw";
  live?: string[];
  /** GitHub's merge queue on every card. `undefined`: the board has no such door. */
  github?: "queued" | "out" | "unknown";
  pending?: { before?: Record<string, string[]>; after?: Record<string, string[]> };
  collectMs?: number;
  measure?: (cards: string[][]) => unknown;
  landDirect?: (side: Side, project: string, task: string) => unknown;
  whenLanded?: null | "throw" | { settled?: unknown };
  landStatus?: Record<string, { phase: string; outcome?: string | null } | null>;
  mergeQueue?: "on" | "off" | "unknown" | "throw";
  landedByPr?: boolean | "throw";
  between?: string[] | null | "throw";
  main?: MainScript | null | "throw";
  dispatcher?: boolean | "resume-fails";
  autoLandFails?: boolean;
  run?: (argv: string[], cwd: string) => Ran;
};

const thrown = <T>(value: T | "throw", what: string): T => { if (value === "throw") throw new Error(`${what} failed`); return value as T; };

export class Side {
  readonly svc: Service;
  readonly home = scratch("home");
  readonly log: unknown[] = [];
  /** Asked behind the answer, so without an order against the rest. */
  readonly resumed: unknown[] = [];
  readonly spawned: unknown[] = [];
  readonly background: Promise<unknown>[] = [];
  readonly hooks: Record<string, any> = {};
  constructor(readonly db: Database, readonly script: Script) { this.svc = createTaskService(db); }

  publish(frame: any) {
    const t = frame.task ?? {};
    this.log.push(["publish", frame.type, frame.projectId, { id: t.id, status: t.status, humanAsk: t.humanAsk, stage: t.stage, landIntent: t.landIntent, checksState: t.checksState }]);
  }
  measure(repo: string, cards: string[][], checks: unknown) {
    this.log.push(["measure", repo, cards, checks]);
    return this.script.measure?.(cards) ?? { measured: cards.map((c) => c[0]), conflicts: [], verdict: "pass" };
  }
  readonly run = async (argv: string[], cwd: string): Promise<Ran> => {
    // The download folder is a new temporary one each time.
    this.spawned.push([argv.map((a, i) => (argv[i - 1] === "-D" ? basename(a) : a)), cwd]);
    return this.script.run?.(argv, cwd) ?? { code: 1, out: "" };
  };
  landDirect(project: string, task: string, options: any) {
    this.log.push(["landDirect", project, task, { recheck: !!options?.recheck, force: !!options?.force }]);
    return this.script.landDirect?.(this, project, task) ?? null;
  }
  tryAutoLand(project: string, task: string) {
    this.log.push(["tryAutoLand", project, task]);
    if (this.script.autoLandFails) throw new Error("tryAutoLand failed");
  }
  resume(task: string, message: string) {
    this.resumed.push([task, message]);
    if (this.script.dispatcher === "resume-fails") throw new Error("resume failed");
  }
  enterTodo(project: string, task: string) { this.log.push(["enterTodo", project, task]); }
  markLandPending(task: string) {
    this.log.push(["markLandPending", task]);
    this.svc.recordLandingState({ taskId: task, state: "unlanded", checkedAt: new Date().toISOString() } as never);
  }
  /** The port of main; `null` = this project has none. */
  main() {
    const m = thrown(this.script.main ?? null, "main port");
    if (!m) return null;
    return {
      recent: async () => thrown(m.recent ?? [], "recent"),
      verdict: async (sha: string) => {
        const v = thrown(m.verdicts?.[sha] ?? { state: "none" }, "verdict");
        return { failed: [] as string[], url: null as string | null, ...v } as any;
      },
      entersAt: async (commit: string, sha: string) => thrown(m.enters?.[commit] ?? "", "entersAt") === sha,
      ...(m.quarantine === undefined ? {} : { quarantine: async () => thrown(m.quarantine as string | null, "quarantine") }),
    };
  }

  /** The rows the two sides must agree on. */
  rows() {
    const all = (table: string) => this.db.query(`SELECT * FROM ${table} ORDER BY rowid`).all();
    return { tasks: all("tasks"), comments: all("task_comments"), path: all("activity_log"), approvals: all("approvals") };
  }
}

// ── steps ───────────────────────────────────────────────────────────────────

/** One call on the phase, or a change of the world between two of them. */
export type Step = { op: string; [arg: string]: unknown } | ((side: Side) => void);
export const hook = (rule: "before" | "after", name: string, task: string, more: Record<string, unknown> = {}): Step =>
  ({ op: "hook", rule, hook: name, project: "p1", task, ...more });

type Outcome = { ok: boolean; value?: unknown; error?: string };
const outcomeOf = async (run: () => unknown): Promise<Outcome> => {
  try { return { ok: true, value: (await run()) ?? null }; }
  // The words a runtime adds to a TypeError (`. (In '...', ...)`) are not Bun's code: cut them.
  catch (e) { return { ok: false, error: e instanceof Error ? e.message.replace(/\. \(In '.*$/s, "") : String(e) }; }
};

/** What the queue answers itself when a hook is absent. */
const WITHOUT: Record<string, unknown> = { solo: false, stillWanted: false, alreadyMerged: false, viaMergeQueue: false, abandon: false, bisect: null, landed: false };

async function bunHook(side: Side, s: any): Promise<unknown> {
  const h = side.hooks[s.rule];
  if (s.hook === "landed" || s.hook === "collectMs") return h[s.hook] ?? WITHOUT[s.hook] ?? null;
  if (!h[s.hook]) return WITHOUT[s.hook] ?? null;
  switch (s.hook) {
    case "measure": return h.measure(s.project, s.tasks);
    case "bisect": return h.bisect(s.project, s.tasks, s.why ?? "");
    // What these throw stops at the queue, which goes on; in Rust they have no error to give.
    case "note": case "dropped": case "onGreen":
      try { return s.hook === "note" ? h.note(s.task, s.why ?? "") : s.hook === "onGreen" ? h.onGreen(s.task) : h.dropped(s.project, s.task); } catch { return null; }
    case "abandon": h.abandon(s.project, s.task, s.why ?? ""); return true;
    default: return h[s.hook](s.project, s.task, s.why ?? "");
  }
}

function bunStep(phase: ReturnType<typeof createCiPhase>, side: Side, s: any): unknown {
  const task = () => side.svc.get(s.task)!.task;
  const options = s.recheck || s.force ? { ...(s.recheck ? { recheck: () => null } : {}), ...(s.force ? { force: true } : {}) } : undefined;
  switch (s.op) {
    case "enter": return phase.enterCiPhase(s.project, s.task, options);
    case "return": return phase.returnToCiPhase(s.project, s.task);
    case "afterDelivery": return phase.afterDelivery(s.project, s.task);
    case "bounceRed": return phase.bounceRed(s.project, s.task);
    case "bounceWithReason": return phase.bounceWithReason(s.project, s.task, s.why, s.as ? { as: s.as } : undefined);
    case "redCommentOf": return phase.redCommentOf(s.task);
    case "inheritedRedOf": return phase.inheritedRedOf(s.project, task());
    case "landThenMeasure": return phase.landThenMeasure(s.project, s.task, options);
    case "resumeCiQueue": return phase.resumeCiQueue();
    case "resumeAfterMeasures": return phase.resumeAfterMeasures();
    case "watchMain": return phase.watchMain(s.project);
    case "watchMainAll": return phase.watchMainAll();
    case "sweep": return phase.sweepAfterLand();
    case "raise": return phase.raiseStalledPath(s.now);
    case "mode": return phase.boardCiMode(s.project);
    case "hasPhase": return phase.boardHasCiPhase(s.project);
    case "landedOnMain": return landedOnMain(side.db, task());
    case "pending": return [phase.pending(s.project), phase.pendingAfter(s.project)];
    case "idleAfter": return phase.idleAfter(s.project);
    case "hook": return bunHook(side, s);
    default: throw new Error(`unknown step ${s.op}`);
  }
}
const { landedOnMain } = await import("../../../server/routes/tasks-ci-phase");

/** The work left behind an answer: every door answers at once, so a few turns of the loop end it. */
async function quiet(side: Side) {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
  while (side.background.length) await side.background.shift();
}

async function onBun(side: Side, steps: Step[]): Promise<Outcome[]> {
  const { script } = side;
  const home = process.env.TOPICS_HOME;
  process.env.TOPICS_HOME = side.home;
  bun = side;
  try {
    const phase = createCiPhase({
      svc: side.svc, db: side.db,
      broadcast: (m) => side.publish(m),
      cardTurnIsLive: (t) => script.live?.includes(t.id) ?? false,
      landDirect: (p, id, o) => side.landDirect(p, id, o),
      markLandPending: (id) => side.markLandPending(id),
      whenLanded: () => (script.whenLanded == null ? null : script.whenLanded === "throw" ? Promise.reject(new Error("land failed")) : Promise.resolve(script.whenLanded.settled)),
      tryAutoLand: async (p, id) => side.tryAutoLand(p, id),
      landStatus: (id) => script.landStatus?.[id] ?? null,
      ...(script.dispatcher ? { dispatcher: { resume: async (id: string, m: string) => side.resume(id, m), onEnterTodo: (p: string, id: string) => side.enterTodo(p, id) } as any } : {}),
      ...(script.repo === undefined ? {} : { integrationRepo: async () => thrown(script.repo!, "repo") }),
      ...(script.github === undefined ? {} : { cardPullRequest: async () => (script.github === "unknown" ? { ok: false, error: "no answer" } : { ok: true, value: { inMergeQueue: script.github === "queued" } }) as any }),
      ...(script.collectMs === undefined ? {} : { integrationCollectMs: script.collectMs }),
      ...(script.mergeQueue === undefined ? {} : { mergeQueueMode: async () => thrown(script.mergeQueue!, "queue mode") as any }),
      ...(script.landedByPr === undefined ? {} : { landedByPullRequest: async () => thrown(script.landedByPr!, "landed by pr") as boolean }),
      ...(script.main === undefined ? {} : { mainCiPort: async () => side.main() as any }),
      ...(script.between === undefined ? {} : { filesBetween: async () => thrown(script.between!, "files between") as any }),
    });
    const out: Outcome[] = [];
    for (const step of steps) {
      if (typeof step === "function") { step(side); continue; }
      out.push(await outcomeOf(() => bunStep(phase, side, step)));
      await quiet(side);
    }
    return out;
  } finally {
    bun = null;
    if (home === undefined) delete process.env.TOPICS_HOME; else process.env.TOPICS_HOME = home;
  }
}

/** The specs `fetchCardEvidence` reads by itself: the same selection, over the same folder. */
export function relatedSpecs(cwd: string, touched: string[]) {
  try {
    const dir = join(cwd, "tests/e2e");
    const all = readdirSync(dir).filter((n) => n.endsWith(".spec.ts")).map((n) => ({ file: `tests/e2e/${n}`, text: readFileSync(join(dir, n), "utf8") }));
    const text = new Map(all.map((s) => [s.file, s.text]));
    return selectSpecs([...touched], all, (f) => readFileSync(join(cwd, f), "utf8")).map((p) => ({ file: p.file, text: text.get(p.file) ?? "", rank: p.rank }));
  } catch { return []; }
}

type Doors = Record<string, (...a: any[]) => unknown>;
export const pictureDoors: Doors = {
  previewView: (files) => pickPreviewView(files),
  isDurablePreview: (current) => isDurablePreviewEvidence(current),
  relatedSpecs: (cwd, touched) => relatedSpecs(cwd, touched),
};

/** `TaskService` and the columns the phase writes, as the `Board` port asks for them. */
export function boardDoors(side: Pick<Side, "db" | "svc">): Doors {
  const { db, svc } = side;
  return {
    get: (id, project) => { const got = svc.get(id, project ? { projectId: project } : undefined); return got ? { task: got.task, comments: got.comments } : null; },
    addComment: (c) => { svc.addComment(c); },
    update: (u) => svc.update(u),
    setLandIntent: (taskId, who, inCi) => svc.setLandIntent({ taskId, who, ...(inCi ? { inCi: true } : {}) }),
    reviewDecision: (taskId, decision, comment, projectId) => svc.reviewDecision({ taskId, by: "system", decision, ...(comment === null ? {} : { comment }), projectId }),
    settings: (project) => svc.getBoardSettings(project),
    rules: (project) => readWorkflowRules(db, project),
    create: (task) => svc.create(task),
    mergedIntoTwin: (projectId, text, description, createdBy, fingerprint) => gateAutomationCard(svc, { projectId, text, description, createdBy, fingerprint }).kind === "merged",
    setWait: (id, reason, since) => { db.run("UPDATE tasks SET wait_reason = ?, wait_since = ?, wait_streak = 0 WHERE id = ?", [reason, since, id]); },
    clearWaitAndChecks: (id) => { db.run("UPDATE tasks SET wait_reason = NULL, wait_since = NULL, wait_streak = 0, checks_state = NULL, checks_commit = NULL WHERE id = ?", [id]); },
    writeCiAfter: (id, mark) => { db.run("UPDATE tasks SET ci_after = ? WHERE id = ?", [mark, id]); },
    leaveCiStage: (id) => { db.run("UPDATE tasks SET stage = NULL WHERE id = ? AND stage = 'ci'", [id]); },
  };
}

const wordDoors: Doors = {
  maxAutoBounces: () => red.MAX_AUTO_BOUNCES,
  isPersonWord: (c) => red.isPersonWord(c),
  bouncesSinceHuman: (comments) => red.bouncesSinceHuman(comments),
  verdict: (card, comments, turnLive) => red.redBounceVerdict(card, comments, { turnLive }),
  bounceMessage: (round, why, lines) => red.redBounceMessage(round, why, lines),
  exhaustedMessage: (round, why) => red.redExhaustedMessage(round, why),
  scheduledMessage: (round, why) => red.scheduledBounceMessage(round, why),
  mainRedNote: () => red.MAIN_RED_NOTE,
  freshSessionNote: () => FRESH_SESSION_NOTE,
  inheritedWait: () => red.INHERITED_RED_WAIT,
  inheritedWindowMs: () => red.INHERITED_RED_WINDOW_MS,
  inheritedCheck: (reason) => red.inheritedRedCheck(reason),
  mainShowsRed: (check, failed) => red.mainShowsCheckRed(check, failed),
  inheritedRed: (failed, main, others) => red.inheritedRed(failed, main, (name) => others[name] ?? 0),
  checksComment: (checks, commit) => formatChecksComment(checks, { commit }),
  failLines: (checks) => failLinesOf(checks),
  isPersonPlace: (file, extra) => personPlace(file, extra) !== null,
  scheduledReviewCmd: (commit) => scheduledReviewCmd(commit),
  claimWords: (comments) => sense.deliveryClaimWords(comments),
  claimedShas: (words) => sense.claimedMainShas(words),
  deniesTheLand: (words) => sense.landIsDeniedInWords(words),
  falseClaims: (repo, words) => sense.falseMainClaims(repo, words),
  sinceMain: async (repo, commit) => { const c = await sense.commitsSinceMain(repo, commit); return c && [c.commits, c.files]; },
  claimNote: (claims, commits, files) => sense.mainClaimReviewNote(claims, commits, files),
  stallMinutes: () => STALL_MINUTES,
  newestModel: (family) => newestClaudeId(family),
  ...pictureDoors,
};

/** A host that answers from a table of functions; a door that throws answers its words. */
export const remoteOf = (doors: Doors, event?: Remote["event"]): Remote => ({
  async ask(method, args): Promise<Answer> {
    const door = doors[method];
    if (!door) throw new Error(`no door ${method}`);
    try { return { ok: (await door(...args)) ?? null }; }
    catch (e) { return { error: (e instanceof Error ? e.message : String(e)) || "failed" }; }
  },
  event,
});

async function onRust(driver: Driver, side: Side, file: string, steps: Step[]): Promise<Outcome[]> {
  const { script, db } = side;
  const main = () => side.main()!;
  const note = createStaleChecksNoter(side.svc);
  const out: Outcome[] = [];
  let at = 0;
  const doors: Doors = {
    ...wordDoors, ...boardDoors(side),
    next: (last) => {
      if (at > 0) out.push(last);
      while (at < steps.length && typeof steps[at] === "function") { (steps[at] as (s: Side) => void)(side); steps = steps.toSpliced(at, 1); }
      return steps[at++] ?? null;
    },
    noteStaleChecks: (id, checks, delivery) => note(id, checks, delivery),
    recordPath: (id, event) => recordPathEvent(db, id, event),
    stalled: (now, queued: string[][]) => findStalledCards(db, now, (p, id) => queued.some((q) => q[0] === p && q[1] === id), async () => script.github ?? "out"),
    queuedStallAsks: async () => (await findQueuedStallAsks(db, async () => script.github ?? "out")).map((c) => ({ ...c, ask: (db.query("SELECT human_ask FROM tasks WHERE id = ?").get(c.taskId) as any).human_ask })),
    swapAsk: (projectId, taskId, from, to) => {
      const now = (db.query("SELECT human_ask FROM tasks WHERE id = ?").get(taskId) as any)?.human_ask || null;
      return now === from ? side.svc.update({ taskId, actor: "human", by: "system", projectId, patch: { humanAsk: to } }) : null;
    },
    measureIntegration: (repo, cards, checks) => side.measure(repo, cards, checks),
    turnIsLive: (t) => script.live?.includes(t.id) ?? false,
    landDirect: (p, id, o) => side.landDirect(p, id, o),
    markLandPending: (id) => side.markLandPending(id),
    whenLanded: () => { if (script.whenLanded === "throw") throw new Error("land failed"); return script.whenLanded ? { settled: script.whenLanded.settled ?? null } : null; },
    landStatus: (id) => script.landStatus?.[id] ?? null,
    tryAutoLand: (p, id) => side.tryAutoLand(p, id),
    integrationRepo: () => thrown(script.repo ?? null, "repo"),
    mergeQueueMode: () => thrown(script.mergeQueue!, "queue mode"),
    landedByPullRequest: () => thrown(script.landedByPr!, "landed by pr"),
    filesBetween: () => thrown(script.between ?? null, "files between"),
    resume: (id, m) => side.resume(id, m),
    enterTodo: (p, id) => side.enterTodo(p, id),
    mainPort: () => side.main() !== null,
    "main.recent": () => main().recent(),
    "main.verdict": (sha) => main().verdict(sha),
    "main.entersAt": (commit, sha) => main().entersAt(commit, sha),
    "main.quarantine": () => main().quarantine?.() ?? null,
    spawn: async (argv, cwd) => ({ ...(await side.run(argv, cwd)), err: "" }),
    publish: (frame) => side.publish(frame),
    request: (rule, project, task) => { side.log.push(["request", rule, project, task]); },
    pending: (rule: "before" | "after", project) => script.pending?.[rule]?.[project] ?? [],
    idle: (rule, project) => { side.log.push(["idle", rule, project]); },
  };
  await driver.call("world", {
    db: file, media: join(side.home, "media"), collectMs: script.collectMs ?? null,
    offers: {
      integrationRepo: script.repo !== undefined, mergeQueueMode: script.mergeQueue !== undefined, landedByPullRequest: script.landedByPr !== undefined,
      mainCi: script.main !== undefined, filesBetween: script.between !== undefined, dispatcher: !!script.dispatcher,
    },
  }, remoteOf(doors));
  return out;
}

// ── the comparison ──────────────────────────────────────────────────────────

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const INSTANT = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g;
/** Generated ids, instants and the side's own folder become the same words on both sides. */
export function erased(value: unknown, home?: string): any {
  const text = JSON.stringify(normalize(value) ?? null);
  return JSON.parse((home ? text.replaceAll(home, "<home>") : text).replace(UUID, "<id>").replace(INSTANT, "<at>"));
}

export type Seen = { results: Outcome[]; log: unknown[]; resumed: unknown[]; spawned: unknown[]; rows: ReturnType<Side["rows"]> };

/** Runs one scenario on both sides and gives what each left behind. */
export async function bothSides(driver: Driver, seed: Seed, script: Script, steps: Step[]): Promise<{ ts: Seen; rust: Seen }> {
  const bytes = seeded(seed);
  const a = new Side(Database.deserialize(bytes), script);
  const ofBun = await onBun(a, steps);
  const file = join(scratch("db"), "topics.db");
  writeFileSync(file, bytes);
  const db = new Database(file);
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 10000");
  const b = new Side(db, script);
  const ofRust = await onRust(driver, b, file, steps);
  const seen = (side: Side, results: Outcome[]): Seen => erased({ results, log: side.log, resumed: side.resumed, spawned: side.spawned, rows: side.rows() }, side.home);
  const both = { ts: seen(a, ofBun), rust: seen(b, ofRust) };
  a.db.close();
  b.db.close();
  for (const dir of [a.home, b.home, join(file, "..")]) rmSync(dir, { recursive: true, force: true });
  return both;
}

/** Writes the files of a fake artifact where `gh run download` was told to. */
export function artifact(argv: string[], files: Record<string, string>): Ran {
  const dir = argv[argv.indexOf("-D") + 1]!;
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return { code: 0, out: "" };
}
