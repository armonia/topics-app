/**
 * One scenario, two engines: Bun's real dispatcher parts on fake deps, and the
 * Rust engine on the fake ports (`src/bin/parity/flow.rs`). Both fakes read the
 * same `script` and behave the same; every write and side effect is recorded in
 * order and compared, plus the final cards, comments and attempts.
 */
import { expect } from "bun:test";
import { createDispatcherCore } from "../../../server/services/task-dispatcher-core";
import { createAdmission } from "../../../server/services/task-dispatcher-admission";
import { createProviderHold } from "../../../server/services/task-dispatcher-hold";
import { createRunTracking } from "../../../server/services/task-dispatcher-runs";
import { createOverflow } from "../../../server/services/task-dispatcher-overflow";
import { createQueueSignals } from "../../../server/services/task-dispatcher-queue";
import { createUsageLedger } from "../../../server/services/task-dispatcher-usage";
import { createKickoff } from "../../../server/services/task-dispatcher-kickoff";
import { createLaunch } from "../../../server/services/task-dispatcher-launch";
import { createFanOut } from "../../../server/services/task-dispatcher-fanout";
import { createTurnEnd } from "../../../server/services/task-dispatcher-turn-end";
import { createResume } from "../../../server/services/task-dispatcher-resume";
import { createTick } from "../../../server/services/task-dispatcher-tick";
import { createClaim } from "../../../server/services/task-dispatcher-claim";
import { createReconcile } from "../../../server/services/task-dispatcher-reconcile";
import { createBoardEvents } from "../../../server/services/task-dispatcher-events";
import type { DispatcherCtx } from "../../../server/services/task-dispatcher-context";
import { WorktreeRefusalError } from "../../../server/services/worktree-manager";
import { BOARD_HOLD_KEY, clearPlanUsage, clearProviderHold, holdUntilLabel, recordPlanUsage, setProviderHold } from "../../../server/lib/provider-hold";
import { classifyTurnError, consumesAttempt, describeTurnEnd, needsHuman, shouldResume, type TurnEndInfo } from "../../../server/providers/stop-reason";
import { isDeliverySheetPath } from "../../../shared/media-kind";
import { commentAsksHuman } from "../../../server/services/tasks";
import { daySpendSentence } from "../../../server/services/dispatch-block-signal";
import { taskModelSelection } from "../../../shared/task-coding-models";
import { formatFanoutComment } from "../../../shared/task-attempt";
import type { Driver } from "../driver";

type Row = Record<string, any>;

export interface Scenario {
  name: string;
  cards: Array<{ id: string; projectId?: string; extra?: Row }>;
  comments?: Record<string, Row[]>;
  attempts?: Row[];
  moves?: Record<string, Row>;
  settings?: Row;
  script?: Row;
  holds?: Record<string, Row>;
  planUsage?: Row;
  steps: Row[];
  /** Extra normalization of both outputs, for what a fake cannot reproduce. */
  strip?: (out: Row) => void;
}

/** Ends a scenario may produce, with what the real functions say about them. */
export function endsTable(ends: Array<Row>): Row {
  const out: Row = {};
  for (const end of ends) {
    const e = end as unknown as TurnEndInfo;
    out[`${end.end ?? ""}|${end.cause ?? ""}|${end.detail ?? ""}`] = {
      describe: describeTurnEnd(e), consumes: consumesAttempt(e), resume: shouldResume(e), human: needsHuman(e),
    };
  }
  return out;
}

/** `classifyTurnError(message)` for the messages a scripted turn throws. */
export const classified = (...messages: string[]): Row =>
  Object.fromEntries(messages.map((m) => [m, classifyTurnError(new Error(m))]));

/** Far-future instants: their labels do not depend on when the test runs. */
export const FAR = Date.UTC(2096, 0, 10, 12, 0, 0);
export const labels = (...instants: number[]): Row =>
  Object.fromEntries(instants.map((t) => [String(t), holdUntilLabel({ untilMs: t }, Date.now())]));

const BASE_SETTINGS = {
  autoDispatch: true, useWorktree: true, dispatchRetryCap: 2, dispatchRetryBackoffS: 60,
  dispatchTimeoutMin: 20, dispatchIdleMin: 10, dispatchEffort: "medium", dispatchMcp: "full",
  dispatchModel: null, dispatchFanOut: 1, nightMode: false, reviewChecks: [] as unknown[], kickoffRules: "",
};

export const LAUNCH_SETTINGS = { useWorktree: true, timeoutMin: 20, idleMin: 10, effort: "medium", mcp: "full" };

/** What `commentAsksHuman` says of every comment the scenario holds. */
const asked = (s: Scenario): Row =>
  Object.fromEntries(Object.values(s.comments ?? {}).flat().map((c) => [c.content, commentAsksHuman(c.content)]));

const sheets = (s: Scenario): Row =>
  Object.fromEntries(s.cards.flatMap((c) => (c.extra?.previewImage ? [[String(c.extra.previewImage).trim(), isDeliverySheetPath(c.extra.previewImage)]] : [])));

/** `taskModelSelection` of every model string the scenario can hand the engine. */
function selections(s: Scenario): Row {
  const models = [
    "", ...s.cards.map((c) => c.extra?.model), s.settings?.dispatchModel, s.script?.pick?.model,
    ...s.steps.map((p) => p.settings?.model), ...Object.values((s.script?.topicModels ?? {}) as Record<string, Row>).map((m) => m.model),
  ].filter((m): m is string => typeof m === "string");
  return Object.fromEntries(models.map((m) => [m, taskModelSelection(m || undefined)]));
}

const clone = <T,>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

function thrown(spec: Row): Error {
  if (spec.name === "WorktreeRefusalError") return new WorktreeRefusalError(spec.message);
  const error = new Error(spec.message) as Error & { code?: string };
  if (spec.code) error.code = spec.code;
  if (spec.name) error.name = spec.name;
  return error;
}

/** The fake world of `fake.rs`, in TypeScript. */
function bunWorld(s: Scenario) {
  const script: Row = clone(s.script ?? {});
  const calls: any[] = [];
  const note = (name: string, args: unknown) => calls.push([name, clone(args) ?? null]);
  const cards = new Map<string, Row>();
  const comments = new Map<string, Row[]>(Object.entries(clone(s.comments ?? {})));
  let attempts: Row[] = clone(s.attempts ?? []);
  const moves = new Map<string, Row>(Object.entries(clone(s.moves ?? {})));
  const settings: Row = { ...BASE_SETTINGS, ...s.settings };
  let topics = 0;
  let worktrees = 0;

  for (const c of s.cards) {
    cards.set(c.id, {
      id: c.id, projectId: c.projectId ?? "p", text: c.id, status: "todo", priority: 1,
      assignedTopicId: null, dispatchState: null, dispatchError: null, dispatchAttempts: 0,
      model: null, blockedByTaskId: null, createdAt: "2026-01-01T00:00:00.000Z", ...clone(c.extra ?? {}),
    });
  }
  const take = (key: string) => (script[key]?.length ? script[key].shift() : undefined);
  const edit = (id: string, change: (c: Row) => void): Row => {
    const card = cards.get(id);
    if (!card) throw thrown({ message: `task ${id} not found`, code: "not_found" });
    change(card);
    card.updatedAt = new Date().toISOString();
    return clone(card);
  };
  /** A write of the work clock: `null` when the card is not there. */
  const clock = (id: string, change: (c: Row, at: string) => void): Row | null =>
    cards.has(id) ? edit(id, (c) => change(c, new Date().toISOString())) : null;
  const comment = (id: string, args: Row): Row => {
    const thread = comments.get(id) ?? [];
    comments.set(id, thread);
    const row = { ...clone(args), id: `${id}-${thread.length + 1}` };
    thread.push(row);
    return clone(row);
  };
  const settled = (id: string) => {
    const b = cards.get(id);
    return !b || b.status === "done" || b.archived === true || (b.status === "review" && b.landingState === "landed");
  };
  const now = () => Date.now();

  const svc: Row = {
    get: (id: string, o?: Row) => {
      const card = cards.get(id);
      if (!card || (o?.projectId && card.projectId !== o.projectId)) return null;
      return clone({ task: card, comments: comments.get(id) ?? [], children: [] });
    },
    list: (input: Row) => clone([...cards.values()].filter((c) => (!input.projectId || c.projectId === input.projectId) && (!input.status || c.status === input.status))),
    release: (args: Row) => {
      note("release", args);
      const id = args.taskId;
      const done = cards.get(id)?.status === "done";
      if (String(args.reason ?? "").trim()) comment(id, { author: args.by ?? "system", content: args.reason });
      return edit(id, (c) => {
        c.assignedTopicId = null;
        c.assignedAgentId = null;
        if (done) { c.dispatchState = null; c.dispatchError = null; return; }
        const requeue = args.requeue === true;
        const keeps = !requeue && (args.keepStatus === true || c.status === "review");
        if (args.rollbackAttempt === true) c.dispatchAttempts = Math.max(0, c.dispatchAttempts - 1);
        if (requeue || (!keeps && args.keepInTodo === true)) c.status = "todo";
        else if (!keeps) c.status = "backlog";
        c.dispatchState = requeue ? "queued" : keeps ? null : args.parkState ?? null;
        c.dispatchError = keeps ? null : args.reason ?? null;
      });
    },
    update: (args: Row) => { note("update", args); return edit(args.taskId, (c) => Object.assign(c, clone(args.patch ?? {}))); },
    addComment: (args: Row) => { note("addComment", args); return comment(args.taskId, args); },
    setDispatchState: (args: Row) => {
      note("setDispatchState", args);
      return edit(args.taskId, (c) => { c.dispatchState = args.state ?? null; c.dispatchError = args.error ?? null; });
    },
    setDispatchWeight: (args: Row) => { note("setDispatchWeight", args); return edit(args.taskId, (c) => { c.dispatchWeight = args.weight ?? null; }); },
    setModel: (args: Row) => {
      note("setModel", args);
      const fail = take("setModel");
      if (fail) throw thrown(fail);
      return edit(args.taskId, (c) => { c.model = args.model ?? null; });
    },
    bindTopic: (args: Row) => { note("bindTopic", args); return edit(args.taskId, (c) => { c.assignedTopicId = args.topicId ?? null; }); },
    bumpDispatchAttempt: (args: Row) => {
      note("bumpDispatchAttempt", args);
      const c = cards.get(args.taskId);
      if (!c || c.status !== "in_progress" || !c.assignedTopicId || c.dispatchAttempts >= args.maxAttempts) return null;
      return edit(args.taskId, (card) => { card.dispatchAttempts++; });
    },
    deferForWait: (args: Row) => {
      note("deferForWait", args);
      const until = new Date(now() + (args.minutes ?? 15) * 60_000).toISOString();
      return edit(args.taskId, (c) => {
        if (c.status === "done") return;
        Object.assign(c, { status: "todo", assignedTopicId: null, dispatchState: "waiting", dispatchError: args.reason ?? null, dispatchDeferredUntil: until });
      });
    },
    deliverToReviewBySystem: (args: Row) => { note("deliverToReviewBySystem", args); return edit(args.taskId, (c) => { c.status = "review"; }); },
    reviewDecision: (args: Row) => {
      note("reviewDecision", args);
      return edit(args.taskId, (c) => { c.status = args.decision === "approve" ? "done" : "in_progress"; });
    },
    raiseAgentUsage: (args: Row) => { note("raiseAgentUsage", args); return edit(args.taskId, () => {}); },
    startWork: (args: Row) => {
      note("startWork", { taskId: args.taskId, reason: args.reason ?? null });
      return clock(args.taskId, (c, at) => { c.workSince = at; delete c.workHeld; });
    },
    bookWork: (args: Row) => { note("bookWork", { taskId: args.taskId, wentOn: args.wentOn ?? false }); return null; },
    holdWork: (args: Row) => {
      note("holdWork", args);
      return clock(args.taskId, (c, at) => { c.workHeld = { since: at, reason: args.reason }; delete c.workSince; });
    },
    stopWork: (args: Row) => {
      note("stopWork", { taskId: args.taskId, lastAliveAt: args.lastAliveAt ?? null });
      const c = cards.get(args.taskId);
      if (!c?.workSince && !c?.workHeld) return null;
      return clock(args.taskId, (card) => { delete card.workSince; delete card.workHeld; });
    },
    workClockOf: () => null,
    stopForgottenWork: (running: (id: string) => boolean) => {
      note("stopForgottenWork", { running: [...cards.keys()].filter(running) });
      return [];
    },
    markInterrupted: (args: Row) => { note("markInterrupted", args); return args.taskIds.length; },
    getBoardSettings: () => clone(settings),
    getGlobalAutoDispatch: () => true,
    getGlobalCap: () => ({ auto: false, max: 10 }),
    listBlockedBy: (id: string) => clone([...cards.values()].filter((c) => c.blockedByTaskId === id)),
    isDispatchBlocked: (id: string) => { const c = cards.get(id); return !!c?.blockedByTaskId && !settled(c.blockedByTaskId); },
    queueCards: (ids: string[]) => clone(ids.map((id) => cards.get(id)).filter(Boolean)),
    cardsByIds: (ids: string[]) => clone(ids.map((id) => cards.get(id)).filter(Boolean)),
    memoryWaiterIds: () => [],
    boardsWithQueuedTodos: () => [],
    getSpendCaps: () => clone(script.caps ?? { perTaskCents: 0, perDayCents: 0 }),
    claimNudge: (args: Row) => args.text,
    projectPaused: () => false,
    framingMark: (id: string) => {
      const list = script.frames?.[id];
      if (!list?.length) return null;
      return clone(list.length > 1 ? list.shift() : list[0]);
    },
    agentSpend: () => clone(script.spend ?? { cents24h: 0, centsTotal: 0, unpricedCostTokens24h: 0, unpricedCostTokensTotal: 0 }),
    agentSpendClearsAt: () => null,
    agentBarred: (id: string) => cards.get(id)?.agentBarred === true,
    owedAnswers: (id: string) => clone(script.owed?.[id] ?? null),
    answersHandedOver: (id: string, answers: Row[]) => {
      note("answersHandedOver", [id, answers]);
      const left = script.owed[id].answers.filter((a: Row) => !answers.some((b) => b.id === a.id));
      script.owed[id] = left.length ? { ...script.owed[id], text: left.map((a: Row) => a.answer).join("\n"), answers: left } : null;
      return null;
    },
  };

  const deps: Row = {
    svc: new Proxy(svc, {
      // A method this fake lacks must show up, not vanish into a `catch`.
      get: (target, key: string) => target[key] ?? (() => { note("MISSING", key); throw new Error(`fake svc lacks ${key}`); }),
    }),
    log: () => {},
    broadcast: (frame: Row) => note("broadcast", frame),
    graceMs: script.graceMs ?? 10,
    retryBackoffMs: script.retryBackoffMs,
    resolveProject: () => ({ path: "/repo", projectStoreId: "store" }),
    createTopic: (opts: Row) => {
      note("createTopic", opts);
      const fail = take("createTopic");
      if (fail) throw thrown(fail);
      topics++;
      const n = String(topics).padStart(8, "0");
      return { topicId: `${n}-topic`, sessionKey: `topic:${n}` };
    },
    runTurn: (sessionKey: string, content: string, opts: Row) => {
      note("runTurn", [sessionKey, content, opts]);
      const turn = take("turns");
      if (!turn) return new Promise(() => {});
      if (turn.card) edit(turn.taskId, (c) => Object.assign(c, clone(turn.card)));
      for (const row of turn.comments ?? []) comment(turn.taskId, row);
      return turn.throw ? Promise.reject(thrown(turn.throw)) : Promise.resolve(clone(turn.end));
    },
    archiveTopic: (topicId: string) => note("archiveTopic", topicId),
    isSessionBusy: (key: string) => script.busy?.[key] === true,
    getTaskReads: (key: string) => clone(script.taskReads?.[key] ?? []),
    getLastAgentText: (key: string) => clone(script.lastAgentText?.[key] ?? null),
    sessionActivity: (key: string) => clone(script.activity?.[key] ?? null),
    agentWorkspace: (id: string) => script.agentWorkspace?.[id] ?? null,
    topicModelSelection: script.topicModels ? (id: string) => clone(script.topicModels[id] ?? null) : undefined,
    setTopicRouting: (id: string, on: boolean) => note("setTopicRouting", [id, on]),
    attempts: {
      list: (taskId: string) => clone(attempts.filter((a) => a.taskId === taskId)),
      create: (input: Row) => {
        note("attemptCreate", input);
        const fail = take("attemptCreate");
        if (fail) throw thrown(fail);
        const row = { id: `attempt-${attempts.length + 1}`, state: "running", ...clone(input) };
        attempts.push(row);
        return clone(row);
      },
      bind: (id: string, patch: Row) => { note("attemptBind", [id, patch]); Object.assign(attempts.find((a) => a.id === id) ?? {}, clone(patch)); },
      finish: (id: string, patch: Row) => { note("attemptFinish", [id, patch]); Object.assign(attempts.find((a) => a.id === id) ?? {}, clone(patch)); },
      clear: (taskId: string) => { note("attemptClear", taskId); attempts = attempts.filter((a) => a.taskId !== taskId); },
      setNoLocalChecksReservation: () => {},
    },
    fallbackMoves: {
      list: () => new Map(clone([...moves])),
      set: (id: string, m: Row) => { note("fallbackSet", [id, m]); moves.set(id, clone(m)); },
      delete: (id: string) => { note("fallbackDelete", id); moves.delete(id); },
    },
  };
  if (!script.noWorktrees) {
    deps.createWorktree = async (store: string, born?: Row) => {
      note("createWorktree", [store, born ?? null]);
      const fail = take("createWorktree");
      if (fail) throw thrown(fail);
      return `wt-${++worktrees}`;
    };
  }
  if (script.deleteWorktree) deps.deleteWorktree = async (id: string) => note("deleteWorktree", id);
  if (script.worktreeHasWork !== undefined) {
    deps.worktreeHasWork = async (id: string) => {
      note("worktreeHasWork", id);
      if (typeof script.worktreeHasWork === "boolean") return script.worktreeHasWork;
      throw thrown(script.worktreeHasWork);
    };
  }
  if (script.worktreeBranch) deps.worktreeBranch = (id: string) => `board/${id}`;
  if (script.setupResult) deps.worktreeSetupResult = (id: string) => clone(script.setupResult[id] ?? null);
  if (script.attemptStats) {
    deps.attemptStats = async (id: string) => {
      note("attemptStats", id);
      const value = script.attemptStats[id] ?? null;
      if (value?.throw) throw thrown(value.throw);
      return clone(value);
    };
  }
  if (script.captureDelivery) {
    deps.captureDelivery = async (id: string) => {
      note("captureDelivery", id);
      if (script.captureDelivery[id]) edit(id, (c) => Object.assign(c, clone(script.captureDelivery[id])));
      return true;
    };
  }
  if (script.uncommitted) {
    deps.uncommittedInWorktree = async (id: string) => { note("uncommittedInWorktree", id); return clone(script.uncommitted[id] ?? null); };
  }
  if (script.preview) {
    deps.preparePreview = async (id: string) => note("preparePreview", id);
    deps.slimWorktree = async (id: string) => note("slimWorktree", id);
  }
  if (script.usage) {
    deps.getSessionUsage = (key: string) => {
      const list = script.usage[key];
      if (!list?.length) return null;
      const next = list.length > 1 ? list.shift() : list[0];
      if (next.throw) throw thrown(next.throw);
      return clone(next);
    };
  }
  if (script.floor) deps.resourceBlock = () => clone(script.floor);
  if (script.probe) {
    deps.resumeProbe = async (ref: Row) => {
      note("resumeProbe", ref);
      if (script.probe.throw) throw thrown(script.probe.throw);
      return typeof script.probe === "object" ? clone(script.probe) : null;
    };
  }
  if (script.revive) {
    deps.reviveWorktree = async (store: string, branch: string, opts: Row) => {
      note("reviveWorktree", [store, branch, opts]);
      if (script.revive.throw) throw thrown(script.revive.throw);
      return clone(script.revive);
    };
  }
  if (script.catchAllPath) {
    deps.catchAllProjectPath = script.catchAllPath;
    deps.catchAllTaskDir = (id: string) => `/catch/${id}`;
  }
  if (script.pick) {
    deps.pickAutoModel = async (task: Row, selection: string | undefined, options: Row) => {
      note("pickAutoModel", [task.id, selection ?? null, options]);
      if (script.pick.throw) throw thrown(script.pick.throw);
      return clone(script.pick);
    };
  }
  if (script.pinnedMissing) deps.pinnedModelMissing = (_p: string, model: string) => script.pinnedMissing[model] === true;
  if (script.providers) {
    deps.resolveTaskProvider = (model: string | undefined) => {
      const value = script.providers[model ?? ""];
      if (typeof value === "string") return value;
      throw thrown(value ?? {});
    };
  }
  if (script.engineFree) deps.engineModelIsFree = (engine: string) => script.engineFree[engine] === true;
  if (script.clientCards) deps.isClientCard = (task: Row) => script.clientCards[task.id] === true;
  if (script.fallbackOrder) deps.fallbackOrder = () => clone(script.fallbackOrder);
  if (script.inactive) deps.isActive = () => false;
  if (script.delegated) deps.delegatedPolicyForTask = (id: string) => clone(script.delegated[id] ?? null);
  if (script.delegatedPhase !== undefined) {
    deps.recordDelegatedPhase = (input: Row) => {
      note("recordDelegatedPhase", input);
      if (script.delegatedPhase?.throw) throw thrown(script.delegatedPhase.throw);
      return script.delegatedPhase;
    };
  }
  if (script.abortTurn) deps.abortTurn = async (key: string, cause: string) => note("abortTurn", [key, cause]);

  const final = () => ({
    calls, cards: clone(Object.fromEntries(cards)), comments: clone(Object.fromEntries(comments)), attempts: clone(attempts),
  });
  return { deps, script, edit, final };
}

function context(deps: Row): DispatcherCtx {
  const ctx = {} as DispatcherCtx;
  ctx.core = createDispatcherCore(deps as never);
  ctx.admission = createAdmission(ctx);
  ctx.hold = createProviderHold(ctx);
  ctx.runs = createRunTracking(ctx);
  ctx.overflow = createOverflow(ctx);
  ctx.queue = createQueueSignals(ctx);
  ctx.usage = createUsageLedger(ctx);
  ctx.kickoff = createKickoff(ctx);
  ctx.launch = createLaunch(ctx);
  ctx.fanout = createFanOut(ctx);
  ctx.turnEnd = createTurnEnd(ctx);
  ctx.resume = createResume(ctx);
  ctx.tick = createTick(ctx);
  ctx.claim = createClaim(ctx);
  ctx.reconcile = createReconcile(ctx);
  ctx.events = createBoardEvents(ctx);
  return ctx;
}

const HOLD_KEYS = ["claude", "codex", "jcode", BOARD_HOLD_KEY];
function resetHolds() {
  for (const key of HOLD_KEYS) clearProviderHold(key);
  clearPlanUsage();
}
const setHold = (key: string, hold: Row) => setProviderHold({ reason: hold.reason, untilMs: hold.untilMs, window: hold.window, provider: key });

async function runBun(s: Scenario): Promise<Row> {
  resetHolds();
  for (const [key, hold] of Object.entries(s.holds ?? {})) setHold(key, hold);
  if (s.planUsage) recordPlanUsage(s.planUsage as never);
  const world = bunWorld(s);
  const ctx = context(world.deps);
  const card = (id: string) => world.deps.svc.get(id)?.task;
  const returns: unknown[] = [];
  const resolved = (step: Row) => ({ path: "/repo", projectStoreId: "store", ...step.resolved });
  const steps: Record<string, (step: Row) => unknown> = {
    launch: (p) => void ctx.launch.launch(p.id, clone(p.settings), resolved(p)),
    fanout: (p) => void ctx.fanout.launchFanOut(p.id, p.n, clone(p.settings), resolved(p)),
    orphan: (p) => void ctx.fanout.recoverOrphanedFanOut(p.id),
    turnEnd: (p) => ctx.turnEnd.onTurnEnd(p.id, p.turnMs, clone(p.end), p.after),
    settleStranded: (p) => ctx.turnEnd.settleStrandedReviewChip(card(p.id)),
    pending: (p) => void ctx.core.pendingResume.set(p.id, clone(p.messages)),
    flight: (p) => void ctx.runs.beginRun(p.id, p.session),
    enterTodo: (p) => ctx.events.onEnterTodo(p.project ?? "p", p.id),
    leaveTodo: (p) => ctx.events.onLeaveTodo(p.id),
    defer: (p) => {
      try {
        const mail = p.mail ? { until: p.mail[0], waitId: p.mail[1] } : undefined;
        return { ok: ctx.events.deferWait(p.id, p.reason, p.minutes, p.byMachine ? "machine" : "agent", mail, p.untilTaskId) };
      } catch (error) { return { err: (error as Error).message }; }
    },
    blockerDone: (p) => ctx.events.onBlockerDone(p.id),
    markInterrupted: (p) => ctx.events.markInterrupted(p.by),
    cancel: (p) => ctx.events.cancelDelegatedTask(card(p.id), p.outcome),
    revoke: (p) => ctx.events.revokeDelegatedCapability(p.capability),
    shutdown: () => ctx.events.shutdown(),
    night: (p) => ctx.events.nightStatus(p.project ?? "p"),
    anchor: (p) => ctx.usage.anchorUsage(p.id, p.session, p.model),
    book: (p) => ctx.usage.bookUsageFloor(p.id, p.session, p.model),
    forget: (p) => ctx.usage.forgetUsage(p.id),
    startLive: (p) => ctx.usage.startLiveTurn(card(p.id), p.session, Date.now(), ctx.usage.sessionUsage(p.session), p.model ?? null),
    endLive: (p) => ctx.usage.endLiveTurn(p.id),
    retryWait: (p) => ctx.usage.broadcastRetryWait(card(p.id), clone(p.wait)),
    machineBlock: () => { const b = ctx.usage.currentMachineBlock(); return b && [b.key, b.reason]; },
    noteBlock: (p) => ctx.usage.noteCurrentMachineBlock(card(p.id), { key: p.key, reason: p.reason }),
    onWall: (p) => ctx.hold.fallback.onWall(card(p.id), clone(p.wait)),
    giveBack: (p) => ctx.hold.fallback.giveBack(p.ids.map(card)),
    setHold: (p) => void setHold(p.key, p.hold),
    clearHold: (p) => clearProviderHold(p.key),
    script: (p) => void Object.assign(world.script, clone(p.patch)),
    cardPatch: (p) => void world.edit(p.id, (c) => Object.assign(c, clone(p.patch))),
  };
  for (const step of s.steps) {
    returns.push((await steps[step.op]!(step)) ?? null);
    await Bun.sleep(30);
  }
  ctx.events.shutdown();
  const ticker = ctx.core.shared.usageTicker;
  if (ticker) clearInterval(ticker);
  resetHolds();
  return clone({ ...world.final(), returns });
}

const ISO = /^20[2-9]\d-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
/** Instants and durations of this run, the two things no run repeats. */
function normalize(value: any, key: string, started: number): any {
  if (typeof value === "number") {
    if (value > 1.6e12 && value < 3e12) return `+${Math.round((value - started) / 10_000) * 10}s`;
    if (key === "agentMs" || key === "addMs") return value < 5000 ? "a moment" : Math.round(value / 1000) * 1000;
    return value;
  }
  if (typeof value === "string") return ISO.test(value) && value !== "2026-01-01T00:00:00.000Z" ? "an instant" : value;
  if (Array.isArray(value)) return value.map((v) => normalize(v, key, started));
  if (value && typeof value === "object") {
    const out: Row = {};
    for (const [k, v] of Object.entries(value)) {
      // A retry frame's base is the turn time just booked: a duration, not a given.
      if (k === "baseMs" && "retry" in value && (v as number) < 5000) { out[k] = "a moment"; continue; }
      if (k === "updatedAt" || k === "inProgressAt" || k === "dispatchQueue") continue;
      out[k] = normalize(v, k, started);
    }
    return out;
  }
  return value;
}

/** The kickoff body has its own parity; what a launch puts around it is compared here. */
function settleTexts(out: Row, s: Scenario): Row {
  for (const call of out.calls) {
    if (call[0] === "runTurn") {
      const content: string = call[1][1];
      const at = content.search(/You are (the exclusive owner of task|ATTEMPT \d)/);
      // A resume envelope (its own parity too): only which messages it carries.
      const said = s.steps.flatMap((p) => (p.messages ?? []).map((m: Row) => m.text)).filter((t: string) => content.includes(t));
      call[1][1] = at >= 0 ? `${content.slice(0, at)}KICKOFF` : `ENVELOPE ${said.join("|")}`;
    }
    if (call[0] === "createTopic" && call[1].systemPrompt) call[1].systemPrompt = "ROLE";
    if (call[0] === "deliverToReviewBySystem" && String(call[1].reason).startsWith("§fanout§")) {
      call[1].reason = formatFanoutComment(JSON.parse(call[1].reason.slice("§fanout§".length)));
    }
  }
  const spoken = (v: any): any => {
    if (typeof v === "string") return v.startsWith("§spend§") ? daySpendSentence(v.slice("§spend§".length)) : v;
    if (Array.isArray(v)) return v.map(spoken);
    return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, spoken(x)])) : v;
  };
  out = spoken(out) as Row;
  s.strip?.(out);
  return out;
}

export async function compare(driver: Driver, s: Scenario): Promise<{ bun: Row; rust: Row }> {
  const started = Date.now();
  const planUsage = s.planUsage ? { ...s.planUsage } : undefined;
  const bun = settleTexts(normalize(await runBun(s), "", started), s);
  const rustStarted = Date.now();
  const rust = settleTexts(normalize(await driver.call("flow.run", {
    ...s,
    settings: { reviewChecks: [], kickoffRules: "", ...s.settings },
    holds: Object.fromEntries(Object.entries(s.holds ?? {}).map(([k, h]) => [k, { sinceMs: started, ...h }])),
    script: { sentinel: true, asks: asked(s), sheets: sheets(s), selections: selections(s), ...s.script, ...(planUsage ? { planUsage } : {}) },
  }), "", rustStarted), s);
  return { bun, rust };
}

export async function same(driver: Driver, s: Scenario): Promise<Row> {
  const { bun, rust } = await compare(driver, s);
  expect(bun.calls.filter((c: any[]) => c[0] === "MISSING")).toEqual([]);
  expect(rust).toEqual(bun);
  return bun;
}
