/**
 * Dispatch passes of Bun (real `TaskService` on an in-memory database) and of
 * Rust (fake store) over the same board: spend cap, project pause, landed
 * delivery, night mode, "by resources" admission and the overflow.
 *
 * What sits behind a port is not the dispatcher's: both sides get the same
 * answer from the same function. Bun calls it as its dependency or import, Rust
 * asks for it over the driver (`Driver.answer`). What is compared is what the
 * dispatcher did with the answers: rows, threads, log lines and outside calls.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createTaskService } from "../../../server/services/tasks";
import { createTaskDispatcher, type DispatcherDeps } from "../../../server/services/task-dispatcher";
import { APP_SETTINGS_DDL, TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../../../server/db/test-schema";
import * as overflow from "../../../server/services/dispatch-overflow";
import { missingCapabilities, capabilityWaitReason } from "../../../server/services/machine-capabilities";
import { carriedBranch, BRANCH_NOWHERE_REASON } from "../../../server/services/branch-on-origin";
import { predictCardMb } from "../../../server/services/dispatch-fleet-plan";
import { wakeBreaker, wakeProbe, nodeBlocked } from "../../../server/services/wake-breaker";
import { decideNight, deadlineFrom } from "../../../server/services/night-mode";
import * as signal from "../../../server/services/dispatch-block-signal";
import { machineBudgetMessage } from "../../../server/services/dispatch-budget-message";
import { createCardPrices } from "../../../server/services/dispatch-card-price";
import { effectiveDispatchCap } from "../../../server/services/dispatch-capacity";
import { reopenedByMainRed, MAIN_RED_NOTE as MAIN_RED_REOPEN_NOTE } from "../../../server/services/red-bounce";
import { admissionVerdict, budgetShare, capMode, estimatedAgentCost, machineBudget, reservedCost } from "../../../shared/board";
import type { Driver } from "../driver";

const PID = "p";
const LOCAL = "mac";
const CLOUD = "cloud-claude";
const PC = "pc";

const BOARD_DDL = `CREATE TABLE board_settings (
  project_id TEXT PRIMARY KEY, require_approval_for_done INTEGER DEFAULT 0,
  require_review_before_done INTEGER DEFAULT 0, block_status_with_pending INTEGER DEFAULT 0,
  only_lead_can_change_status INTEGER DEFAULT 0, max_agents INTEGER DEFAULT 5, auto_expire_hours INTEGER DEFAULT 24,
  auto_dispatch INTEGER NOT NULL DEFAULT 0, dispatch_effort TEXT NOT NULL DEFAULT 'medium', dispatch_model TEXT,
  dispatch_use_worktree INTEGER NOT NULL DEFAULT 1, dispatch_timeout_min INTEGER NOT NULL DEFAULT 20,
  dispatch_idle_min INTEGER NOT NULL DEFAULT 5, dispatch_mcp TEXT, dispatch_retry_cap INTEGER,
  dispatch_retry_backoff_s INTEGER, review_checks TEXT, kickoff_rules TEXT, max_agents_auto INTEGER,
  dispatch_fanout INTEGER, dispatch_paused INTEGER NOT NULL DEFAULT 0,
  night_mode INTEGER NOT NULL DEFAULT 0, night_mode_until TEXT, night_mode_started_at TEXT,
  dispatch_overflow INTEGER NOT NULL DEFAULT 1, dispatch_stay_local INTEGER NOT NULL DEFAULT 0, dispatch_placement TEXT)`;
const COMMENTS_DDL = `CREATE TABLE task_comments (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT NOT NULL DEFAULT 'user', content TEXT NOT NULL,
  mentions TEXT, media TEXT, created_at TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'comment', message_id TEXT)`;

const COLUMNS: Record<string, string> = {
  text: "text", description: "description", status: "status", priority: "priority", model: "model",
  dispatchAttempts: "dispatch_attempts", dispatchState: "dispatch_state", dispatchWeight: "dispatch_weight",
  machineId: "machine_id", stayLocal: "stay_local", planFirst: "plan_first", agentId: "agent_id",
  priorBranch: "prior_branch", deliveryCommit: "delivery_commit", reopenedActor: "reopened_actor",
  agentCostCents: "agent_cost_cents", overflowedAt: "overflowed_at", requires: "requires",
  claudeTaskId: "claude_task_id", deliveryUncommittedFiles: "delivery_uncommitted_files",
};

interface Card { id: string; extra?: Record<string, unknown> }
export interface Scenario {
  name: string;
  cards: Card[];
  settings?: Record<string, unknown>;
  cap?: Record<string, unknown>;
  ticks?: number;
  comments?: Record<string, { author: string; content: string; kind?: string }[]>;
  /** `resourceBlock`'s verdict. */
  floor?: Record<string, unknown> | ((tick: number, hold: { cardGB: number }) => Record<string, unknown> | null);
  capacity?: Record<string, unknown>;
  humanSessions?: number;
  spend?: { perTaskCents?: number; perDayCents?: number; cents24h?: number | ((tick: number) => number); clearsAt?: number | null; throws?: "caps" | "spend" };
  paused?: boolean;
  landed?: { answer?: boolean | null | "throw"; mainRed?: boolean; settle?: "refuse" | "throw" };
  budget?: { sample: Record<string, unknown> | null; costs?: number[] };
  machines?: overflow.OverflowMachine[];
  /** `false`: no git origin. */
  origin?: boolean;
  github?: boolean;
  cloudCredit?: boolean;
  cloudQuota?: "ok" | "over" | "unknown";
  cloudPaced?: string;
  cloudRefusal?: boolean;
  localCaps?: Record<string, unknown>;
  localFiles?: boolean | null;
  repoPath?: string;
  push?: "ok" | "fail" | "nowhere";
  wakeHook?: boolean;
  /** The ports that fail. */
  fails?: ("machines" | "move" | "origin" | "push" | "classify")[];
}

const sampled = <T>(v: T | ((tick: number) => T), tick: number): T => (typeof v === "function" ? (v as (t: number) => T)(tick) : v);
/** What crosses the driver: no `undefined`, no functions. */
const plain = <T>(v: T): T => (v === undefined ? (null as T) : (JSON.parse(JSON.stringify(v)) as T));

/** The hosts and rules of one side: fresh for each, so no memory crosses over. */
function world(s: Scenario, settings: Record<string, unknown>) {
  const calls: unknown[] = [];
  const state = { tick: -1 };
  const ledger = overflow.createSentLedger();
  const prices = createCardPrices({
    measured: () => null, machineMeasured: () => null, peaks: () => [], isCliRuntime: () => false,
    board: () => ({ reviewChecks: [], dispatchUseWorktree: !!settings.dispatchUseWorktree }) as never,
    taskOf: (id) => ({ projectId: PID, dispatchWeight: (s.cards.find((c) => c.id === id)?.extra?.dispatchWeight as string) ?? null }) as never,
  });
  // The breakers and the block signal are process wide: both sides start clean.
  for (const m of s.machines ?? []) { wakeBreaker.success(m.id); wakeProbe.forget(m.id); }
  signal.setDispatchBlock(null);
  signal.setMemoryWait(null);
  for (const c of s.cards) { signal.setNodeWaking(c.id, null); signal.setCloudPaceHold(c.id, null); signal.setCloudRefusalHold(c.id, null); }

  const spend = () => {
    if (s.spend?.throws === "spend") throw new Error("ledger unreadable");
    return { cents24h: sampled(s.spend?.cents24h ?? 0, state.tick), centsTotal: 0, unpricedCostTokens24h: 0, unpricedCostTokensTotal: 0 };
  };
  const caps = () => {
    if (s.spend?.throws === "caps") throw new Error("caps unreadable");
    return { perTaskCents: s.spend?.perTaskCents ?? 0, perDayCents: s.spend?.perDayCents ?? 0 };
  };
  const landed = () => {
    if (s.landed?.answer === "throw") throw new Error("git is gone");
    return s.landed?.answer ?? null;
  };
  const settle = (args: { taskId: string; reason?: string }) => {
    calls.push(["settleLanded", args]);
    if (s.landed?.settle === "throw") throw new Error("cannot close");
    return s.landed?.settle !== "refuse";
  };
  const resourceBlock = (hold: unknown) => {
    // The memory queue publisher (another slice, silent in the Rust fake port)
    // reads the floor again when it is notified: not a read of the pass.
    if (!new Error().stack!.includes("dispatch-memory-queue")) calls.push(["resourceBlock", plain(hold)]);
    return typeof s.floor === "function" ? s.floor(state.tick, hold as { cardGB: number }) : s.floor ?? null;
  };
  const failing = (port: NonNullable<Scenario["fails"]>[number]) => !!s.fails?.includes(port);
  const machines = () => { if (failing("machines")) throw new Error("no machine store"); return s.machines!; };
  const push = (projectId: string, branch: string) => {
    calls.push(["push", projectId, branch]);
    if (s.push === "fail") return { ok: false as const, reason: "rejected by the remote" };
    if (s.push === "nowhere") return { ok: false as const, reason: BRANCH_NOWHERE_REASON };
    return { ok: true as const };
  };
  const run = (input: { baseUrl: string; body: { originTaskId: string; baseBranch?: string | null } }) => {
    calls.push(["createRun", input.baseUrl, input.body.originTaskId, input.body.baseBranch ?? null]);
    return { runId: "run-1" };
  };
  const hook = (payload: unknown) => {
    calls.push(["hook", payload]);
    return s.wakeHook === false ? { ok: false, reason: "asleep" } : { ok: true };
  };
  const originUrl = s.origin === false ? null : "https://github.com/acme/app.git";
  const address: Record<string, string> = { [CLOUD]: "claude-cloud://", [PC]: "https://pc.local" };
  const nameOf = (id: string) => s.machines?.find((m) => m.id === id)?.name ?? null;
  const refusal = s.cloudRefusal ? { repo: "acme/app", accounts: [{ account: "one", untilMs: Date.UTC(2030, 0, 1) }] } : null;
  const night = (input: Record<string, unknown>) => decideNight({
    ...(input as never as Parameters<typeof decideNight>[0]),
    startedAt: input.startedAt == null ? null : new Date(input.startedAt as number),
    now: new Date(input.now as number),
  });

  const loads = (choice: Record<string, unknown>) => ({
    ...(choice as object),
    cardMb: (choice.cardMb as number | null) ?? undefined,
    load: (id: string) => (choice.load as Record<string, number | null>)[id] ?? Infinity,
    wakeBlocked: (id: string) => !!(choice.wakeBlocked as Record<string, boolean>)[id],
  }) as overflow.OverflowChoice;

  /** Rule by rule, the answer Rust gets: the function Bun runs. */
  const rules: Record<string, (...a: any[]) => unknown> = {
    beforeTick: () => { state.tick++; return null; },
    resourceBlock,
    getSpendCaps: () => { try { return caps(); } catch (e) { return { throw: (e as Error).message }; } },
    agentSpend: () => { try { return spend(); } catch (e) { return { throw: (e as Error).message }; } },
    agentSpendClearsAt: () => s.spend?.clearsAt ?? null,
    projectPaused: () => !!s.paused,
    hasDeliveryLanded: () => !!s.landed,
    deliveryLanded: (repo: string, commit: string) => { calls.push(["deliveryLanded", repo, commit]); try { return landed(); } catch (e) { return { throw: (e as Error).message }; } },
    mainIsRed: () => s.landed?.mainRed ?? null,
    reopenedByMainRed: (comments: never[]) => reopenedByMainRed(comments),
    settleLanded: (args: never) => { try { return settle(args); } catch (e) { return { throw: (e as Error).message }; } },
    stopCardProcesses: (id: string) => { calls.push(["stopCardProcesses", id]); return true; },
    decideNight: (input: Record<string, unknown>) => night(input),
    deadlineFrom: (from: number, until: string) => deadlineFrom(new Date(from), until)?.getTime() ?? null,
    humanSessionsLive: () => s.humanSessions ?? 0,
    publishDispatchBlock: (floor: string | null, day: string | null, pressure: string | null) => signal.publishDispatchBlock(floor, day, pressure),
    setMemoryWait: (wait: [number, number] | null) => { signal.setMemoryWait(wait ? { needGB: wait[0], freeGB: wait[1] } : null); return true; },
    budgetSample: () => s.budget?.sample ?? null,
    agentCostSamples: () => s.budget?.costs ?? [],
    activeFrozenCount: () => 0,
    capInResourcesMode: (cap: never) => capMode(cap) === "resources",
    effectiveDispatchCap: (cap: never, rec: number | null) => effectiveDispatchCap(cap, rec),
    budgetShare: (cap: never) => budgetShare(cap),
    estimatedAgentCost: (samples: number[]) => estimatedAgentCost(samples),
    reservedCoreUnits: (launches: number[], cost: never, now: number) => reservedCost(launches, cost, now).coreUnits,
    admissionVerdict: (sample: never, share: number, cost: never, gate: never) => admissionVerdict(sample, share, cost, gate),
    usableMemGB: (sample: never, share: number) => machineBudget(sample, share).usableMemGB,
    machineBudgetMessage: (v: never, cores: number, share: number, mem: never) => machineBudgetMessage(v, cores, share, mem),
    cardPriceGB: (projectId: string | null, weight: string | null) => prices.priceFor(projectId, weight as never),
    reservationPerCard: (launches: [string, number][], now: number) => prices.reservationPerCard(launches, now),
    reservedMemGB: (launches: [string, number][], now: number) => prices.reservedMemGB(launches, now),

    homeDir: () => "/home/u",
    overflowEligible: (card: never, board: never, localId: string | null, root: string | null, home: string, covers: boolean | null) =>
      overflow.overflowEligible(card, board, localId, { root, home }, covers === null ? undefined : { covers: () => covers }),
    macOnlyMatch: (card: never, root: string | null, home: string) => overflow.macOnlyMatch(card, { root, home }),
    needsMacBridge: (card: never, root: string | null, home: string) => overflow.needsMacBridge(card, { root, home }),
    effectiveRequires: (card: never) => overflow.effectiveRequires(card),
    machineFitsRequires: (m: never, requires: string[] | null) => overflow.machineFitsRequires(m, requires),
    effectiveSlots: (m: never, running: number | null, now: number, cardMb: number | null) => overflow.effectiveSlots(m, running ?? Infinity, now || Date.now(), cardMb ?? undefined),
    machineForbidden: (m: never, blocked: boolean) => overflow.machineForbidden(m, () => blocked),
    machineLacksModel: (m: never, model: string | null) => overflow.machineLacksModel(m, model),
    machineMute: (m: never, now: number) => overflow.machineMute(m, now),
    pinBoundReason: (card: never, pinned: never, others: never) => overflow.pinBoundReason(card, pinned, others),
    pickOverflowMachine: (machines: never, choice: Record<string, unknown>) => overflow.pickOverflowMachine(machines, loads(choice)),
    pickReassignTarget: (machines: never, pinned: string, choice: Record<string, unknown>) => overflow.pickReassignTarget(machines, pinned, loads(choice)),
    pickNodeToWake: (machines: never, model: string | null, load: Record<string, number>, due: Record<string, boolean>) =>
      overflow.pickNodeToWake(machines, { model, load: (id) => load[id] ?? Infinity, due: (id) => !!due[id] }),
    withSent: (m: never) => ledger.withSent(m),
    noteSent: (m: never) => { ledger.noteSent(m); return true; },
    pinBoundNote: (name: string, reason: string) => overflow.pinBoundNote(name, reason),
    reassignNote: (from: string, to: string | null, mute: number | null) => overflow.reassignNote(from, to, mute ?? undefined),
    textHoldNote: (matched: string) => overflow.textHoldNote(matched),
    verdictHoldNote: () => overflow.verdictHoldNote(),
    overflowNote: (name: string) => overflow.overflowNoteImmediate(name),
    missingCapabilities: (caps_: never, requires: string[]) => missingCapabilities(caps_, requires),
    capabilityWaitReason: (missing: string[], holder: string | null) => capabilityWaitReason(missing, holder),
    carriedBranch: (task: never, phantom: string[]) => carriedBranch(task, new Set(phantom)),
    predictCardMb: (kind: never, peak: number | null) => predictCardMb({ kind, measuredPeakMb: peak }),
    nodeBlocked: (id: string) => nodeBlocked(id),
    wakeHasFailed: (id: string) => wakeBreaker.hasFailed(id),
    wakeFailed: (id: string) => { wakeBreaker.failure(id); return true; },
    wakeProbeDue: (id: string) => wakeProbe.due(id),
    wakeProbeBegin: (id: string) => { wakeProbe.begin(id); return true; },
    wakeProbeSettle: (id: string) => { wakeProbe.settle(id); return true; },
    wakeProbeNextAt: (id: string) => wakeProbe.nextAt(id),
    setNodeWaking: (id: string, note: never) => { signal.setNodeWaking(id, note); return true; },
    setCloudPaceHold: (id: string, reason: string | null) => { signal.setCloudPaceHold(id, reason); return true; },
    setCloudRefusalHold: (id: string, hold: never) => { signal.setCloudRefusalHold(id, hold); return true; },

    localCapabilities: () => s.localCaps ?? null,
    macBridgeCovers: () => null,
    cloudCredit: () => s.cloudCredit ?? true,
    cloudQuota: () => s.cloudQuota ?? "unknown",
    cloudPaced: () => !!s.cloudPaced,
    cloudPaceReason: () => s.cloudPaced ?? null,
    cloudRefusesProject: () => refusal,
    githubOriginOf: () => s.github ?? true,
    repoPathOfTask: () => s.repoPath ?? null,
    classifyLocalFiles: () => (failing("classify") ? { throw: "model down" } : s.localFiles === undefined ? null : { verdict: s.localFiles }),
    overflowMachines: () => { try { return machines(); } catch (e) { return { throw: (e as Error).message }; } },
    overflowToMachine: () => (failing("move") ? { throw: "database is locked" } : true),
  };

  /** `deps.node` method by method, under the names the Rust port gives them. */
  const node: Record<string, (...a: any[]) => unknown> = {
    local_machine_id: () => ({ ok: LOCAL }),
    base_url_of: (id: string) => ({ ok: address[id] ?? null }),
    token_of: () => ({ ok: "tok" }),
    name_of: (id: string) => ({ ok: nameOf(id) }),
    project_path_of: () => ({ ok: "/repo" }),
    origin_url_of: () => (failing("origin") ? { err: { message: "not a repository" }, later: true } : { ok: originUrl, later: true }),
    has_git_identity: () => ({ ok: false }),
    ensure_branch_on_origin: (p: string, b: string) => {
      const answer = push(p, b);
      return failing("push") ? { err: { message: "push blew up" }, later: true } : { ok: answer, later: true };
    },
    create_run_with_bundle: () => ({ absent: true }),
    create_run: (input: never) => ({ ok: run(input), later: true }),
    node_run_description: () => ({ ok: "work" }),
    run_node_hook: (_id: string, payload: unknown) => ({ ok: hook(payload), later: true }),
    carried_branch: (task: never, skip: string[]) => ({ ok: carriedBranch(task, new Set(skip)) }),
  };

  return {
    calls,
    state,
    answer: (name: string, args: unknown[]) => {
      if (name.startsWith("node.")) return node[name.slice(5)]?.(...args) ?? { ok: null };
      return plain(rules[name]!(...args));
    },
    /** Which rules Rust must ask: a dependency the scenario leaves out stays absent. */
    asked: () => [
      ...Object.keys(rules).filter((r) => (r === "localCapabilities" ? !!s.localCaps : r === "overflowMachines" ? !!s.machines : true)),
      "node",
    ],
    deps: {
      resourceBlock: (hold: unknown) => resourceBlock(hold) as never,
      ...(s.capacity ? { capacity: () => s.capacity as never } : {}),
      humanSessionsLive: () => s.humanSessions ?? 0,
      ...(s.budget ? { budgetSample: () => s.budget!.sample as never, agentCostSamples: () => s.budget!.costs ?? [] } : {}),
      ...(s.landed ? {
        deliveryLanded: async (repo: string, commit: string) => { calls.push(["deliveryLanded", repo, commit]); return landed(); },
        ...(s.landed.mainRed !== undefined ? { mainIsRed: async () => s.landed!.mainRed! } : {}),
        stopCardProcesses: async (id: string) => { calls.push(["stopCardProcesses", id]); },
      } : {}),
      ...(s.machines ? {
        overflowMachines: machines,
        node: {
          localMachineId: () => LOCAL,
          baseUrlOf: (id: string) => address[id] ?? null,
          tokenOf: () => "tok",
          nameOf,
          projectPathOf: () => "/repo",
          originUrlOf: async () => { if (failing("origin")) throw new Error("not a repository"); return originUrl; },
          ensureBranchOnOrigin: async (a: { projectId: string; branch: string }) => {
            const answer = push(a.projectId, a.branch);
            if (failing("push")) throw new Error("push blew up");
            return answer;
          },
          createRun: async (input: never) => run(input),
          readRun: async () => new Promise<never>(() => {}),
          fetchBundle: async () => ({ empty: true as const }),
          cancelRun: async () => {},
          plantBranch: async () => ({ planted: true, commit: "c0ffee", commitCount: 1, reason: null }),
          hooks: { declares: () => true, run: async (_n: string, payload: unknown) => hook(payload) },
        } as never,
        cloudCredit: () => s.cloudCredit ?? true,
        cloudQuota: () => s.cloudQuota ?? "unknown",
        githubOriginOf: async () => s.github ?? true,
        ...(s.cloudPaced ? { cloudPaced: () => true, cloudPaceReason: () => s.cloudPaced! } : {}),
        ...(s.cloudRefusal ? { cloudRefusesProject: () => refusal } : {}),
        ...(s.localCaps ? { localCapabilities: () => s.localCaps as never } : {}),
        ...(s.localFiles !== undefined || failing("classify") ? { classifyLocalFiles: async () => { if (failing("classify")) throw new Error("model down"); return s.localFiles!; } } : {}),
        ...(s.repoPath ? { repoPathOfTask: () => s.repoPath! } : {}),
      } : {}),
    } satisfies Partial<DispatcherDeps>,
  };
}

const boardSettings = (s: Scenario) => ({ autoDispatch: true, dispatchUseWorktree: false, dispatchRetryCap: 2, ...s.settings });
const capOf = (s: Scenario) => ({ auto: false, max: 10, ...s.cap });
const statusLine = /^[a-z_]+→[a-z_]+$/;

async function bun(s: Scenario) {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY)");
  db.run("CREATE TABLE machines (id TEXT PRIMARY KEY, name TEXT, base_url TEXT)");
  for (const ddl of [TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL, APP_SETTINGS_DDL, BOARD_DDL, COMMENTS_DDL]) db.run(ddl);
  for (const id of [LOCAL, CLOUD, PC]) db.run("INSERT INTO machines (id) VALUES (?)", [id]);
  const svc = createTaskService(db);
  const { nightMode, nightModeUntil, nightModeStartedAt, dispatchPlacement, ...rest } = boardSettings(s) as Record<string, unknown>;
  svc.updateBoardSettings(PID, rest as never);
  db.run("UPDATE board_settings SET night_mode = ?, night_mode_until = ?, night_mode_started_at = ?, dispatch_placement = ? WHERE project_id = ?",
    [nightMode ? 1 : 0, (nightModeUntil as string) ?? null, (nightModeStartedAt as string) ?? null, (dispatchPlacement as string) ?? null, PID]);
  for (const [i, c] of s.cards.entries()) {
    const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    const row: Record<string, unknown> = { id: c.id, project_id: PID, text: c.id, status: "todo", priority: 1, created_at: ts, updated_at: ts };
    for (const [key, value] of Object.entries(c.extra ?? {})) {
      if (key === "overflowSkipMachines") {
        row.overflow_skip_machine = (value as string[]).join(",");
        row.overflow_skip_until = "2999-01-01T00:00:00.000Z";
        continue;
      }
      const column = COLUMNS[key];
      if (!column) throw new Error(`no column for ${key}`);
      row[column] = key === "requires" ? JSON.stringify(value) : typeof value === "boolean" ? Number(value) : value;
    }
    const keys = Object.keys(row);
    db.run(`INSERT INTO tasks (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, keys.map((k) => row[k]) as never[]);
  }
  for (const [taskId, thread] of Object.entries(s.comments ?? {})) {
    for (const c of thread) svc.addComment({ taskId, author: c.author, content: c.content, kind: (c.kind ?? "comment") as never });
  }

  const w = world(s, boardSettings(s));
  const logs: string[] = [];
  let topics = 0;
  let turns = 0;
  // The same answers the Rust fake store gives.
  const on = (id: string) => (db.query("SELECT id, status FROM tasks WHERE machine_id = ?").all(id) as { id: string; status: string }[]);
  Object.assign(svc, {
    getGlobalCap: () => capOf(s),
    getSpendCaps: () => { const c = w.answer("getSpendCaps", []) as { throw?: string }; if (c.throw) throw new Error(c.throw); return c; },
    agentSpend: () => { const v = w.answer("agentSpend", []) as { throw?: string }; if (v.throw) throw new Error(v.throw); return v; },
    agentSpendClearsAt: () => s.spend?.clearsAt ?? null,
    projectPaused: () => !!s.paused,
    countOnMachine: (id: string) => on(id).length,
    countRunningOnMachine: (id: string, except?: string) => on(id).filter((r) => r.status === "in_progress" && r.id !== except).length,
    restingOnMachine: () => [],
    settleLanded: (args: { taskId: string; by: string; reason?: string }) => {
      const answer = w.answer("settleLanded", [args]) as boolean | { throw: string };
      if (typeof answer === "object") throw new Error(answer.throw);
      if (answer) db.run("UPDATE tasks SET status = 'done' WHERE id = ?", [args.taskId]);
      return svc.get(args.taskId)!.task;
    },
    ...(s.fails?.includes("move") ? { overflowToMachine: () => { throw new Error("database is locked"); } } : {}),
  });
  const deps: DispatcherDeps = {
    ...w.deps,
    svc,
    broadcast: () => {},
    resolveProject: () => ({ path: "/repo", projectStoreId: "store" }),
    createTopic: () => {
      topics++;
      const n = String(topics).padStart(8, "0");
      db.run("INSERT INTO topics (id) VALUES (?)", [`${n}-topic`]);
      return { topicId: `${n}-topic`, sessionKey: `topic:${n}` };
    },
    runTurn: () => { turns++; return new Promise(() => {}); },
    log: (m: string, e?: unknown) => logs.push(e ? `${m}: ${(e as Error).message ?? e}` : m),
  } as DispatcherDeps;
  const printed = console.log;
  console.log = (...a: unknown[]) => { const line = a.join(" "); if (line.startsWith("[dispatch] ")) logs.push(line); else printed(...a); };
  try {
    const dispatcher = createTaskDispatcher(deps);
    for (let i = 0; i < (s.ticks ?? 1); i++) {
      w.answer("beforeTick", []);
      await dispatcher.tick(PID);
      await Bun.sleep(5);
    }
    const cards = s.cards.map((c) => {
      const got = svc.get(c.id)!;
      return {
        id: c.id,
        status: got.task.status,
        attempts: got.task.dispatchAttempts,
        chip: got.task.dispatchState ?? null,
        error: got.task.dispatchError ?? null,
        machine: got.task.machineId ?? null,
        bound: !!got.task.assignedTopicId,
        comments: got.comments.map((x) => x.content).filter((t) => !statusLine.test(t)),
      };
    });
    const nightAfter = (db.query("SELECT night_mode FROM board_settings WHERE project_id = ?").get(PID) as { night_mode: number }).night_mode;
    dispatcher.shutdown();
    return { cards, logs, turns, nightMode: !!nightAfter, calls: w.calls, published: published(s) };
  } finally {
    console.log = printed;
  }
}

async function rust(driver: Driver, s: Scenario) {
  const settings = boardSettings(s);
  const w = world(s, settings);
  driver.answer(w.answer);
  const got = (await driver.call("tick.run", {
    rules: w.asked(),
    cards: s.cards,
    comments: s.comments ?? {},
    settings,
    globalCap: capOf(s),
    capacity: s.capacity,
    machines: s.machines,
    node: !!s.machines,
    ticks: s.ticks,
  })) as { cards: { comments: string[] }[]; logs: string[]; turns: number; nightMode: unknown };
  return {
    ...got,
    cards: got.cards.map((c) => ({ ...c, comments: c.comments.filter((t) => !statusLine.test(t)) })),
    logs: got.logs.map((l) => l.replace(/^\S+ \[dispatcher\] /, "")),
    nightMode: !!got.nightMode,
    calls: w.calls,
    published: published(s),
  };
}

/** What the board's card mapper reads of the pass, beside the rows. */
const published = (s: Scenario) => ({
  block: signal.currentDispatchBlock(),
  memoryWait: signal.currentMemoryWait(),
  holds: s.cards.map((c) => [signal.nodeWakingOf(c.id)?.node ?? null, signal.cloudPaceHoldOf(c.id), signal.cloudRefusalHoldOf(c.id)]),
});

/** Instants and ids that differ between two runs of the same thing. */
const steady = (v: unknown): unknown => JSON.parse(JSON.stringify(v)
  .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "<time>")
  .replace(/wake-probe:/g, "probe:"));

/** What a call made in the background is about; `null` for a call of the pass. */
const launchOf = (call: unknown): string | null => {
  const [kind, first, second] = call as [string, { task_id?: string }, string];
  if (kind === "createRun") return second;
  if (kind === "push") return second;
  return kind === "hook" && first.task_id ? first.task_id : null;
};
/**
 * The launches and branch pushes of one pass run beside it, and how their awaits
 * interleave is the scheduler's: each card's calls are compared in their own order.
 */
function perCard<T extends { calls: unknown[] }>(side: T): T {
  const launches = side.calls.filter((c) => launchOf(c) !== null).sort((a, b) => launchOf(a)!.localeCompare(launchOf(b)!));
  return { ...side, calls: [...side.calls.filter((c) => launchOf(c) === null), ...launches] };
}

export function compare(driver: Driver, s: Scenario): void {
  test(s.name, async () => {
    const want = perCard(await bun(s));
    expect(steady(perCard(await rust(driver, s)))).toEqual(steady(want));
  });
}

const card = (id: string, extra: Record<string, unknown> = {}): Card => ({ id, extra });
const hoursFromNow = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const hhmm = (h: number) => { const d = new Date(Date.now() + h * 3_600_000); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

const quiet = { load1: 1, cores: 8 };
const SPEND: Scenario[] = [
  { name: "day cap reached: held, said once", cards: [card("a"), card("b")], spend: { perDayCents: 500, cents24h: 700 }, ticks: 3 },
  { name: "day cap not reached", cards: [card("a")], spend: { perDayCents: 500, cents24h: 499 } },
  { name: "day cap lifts and the queue says so", cards: [card("a")], spend: { perDayCents: 500, cents24h: (t) => (t < 2 ? 500 : 10) }, ticks: 3 },
  { name: "card cap holds that card only", cards: [card("a", { agentCostCents: 300 }), card("b", { agentCostCents: 299 })], spend: { perTaskCents: 300 }, ticks: 3 },
  { name: "card cap with an uncounted card", cards: [card("a")], spend: { perTaskCents: 1 } },
  { name: "unreadable caps fail open", cards: [card("a", { agentCostCents: 900 })], spend: { perTaskCents: 1, perDayCents: 1, cents24h: 100, throws: "caps" } },
  { name: "unreadable ledger fails open", cards: [card("a")], spend: { perDayCents: 1, throws: "spend" } },
  { name: "floor wins over the day cap", cards: [card("a")], spend: { perDayCents: 1, cents24h: 100 }, floor: { reason: "Disco quasi pieno: 3 GB", kind: "disk", memoryFirstCardExempt: false }, ticks: 2 },
];
const PAUSE: Scenario[] = [
  { name: "project paused: held, said once", cards: [card("a"), card("b")], paused: true, ticks: 3 },
  { name: "card cap speaks before the pause", cards: [card("a", { agentCostCents: 10 }), card("b")], paused: true, spend: { perTaskCents: 5 }, ticks: 2 },
];

const delivered = (extra: Record<string, unknown> = {}) => card("a", { deliveryCommit: "abcdef1234567890", ...extra });
const LANDED: Scenario[] = [
  { name: "delivery on main closes the card", cards: [delivered(), card("b")], landed: { answer: true } },
  { name: "delivery not on main starts", cards: [delivered()], landed: { answer: false } },
  { name: "unknown landing starts", cards: [delivered()], landed: { answer: null } },
  { name: "failing landing probe starts", cards: [delivered()], landed: { answer: "throw" } },
  { name: "a person's reopen is not probed", cards: [delivered({ reopenedActor: "human" })], landed: { answer: true } },
  { name: "sent back by a red main still red", cards: [delivered({ reopenedActor: "system" })], comments: { a: [{ author: "system", content: MAIN_RED_REOPEN_NOTE, kind: "service" }] }, landed: { answer: true, mainRed: true } },
  { name: "sent back by a red main now green", cards: [delivered({ reopenedActor: "system" })], comments: { a: [{ author: "system", content: MAIN_RED_REOPEN_NOTE, kind: "service" }] }, landed: { answer: true, mainRed: false } },
  { name: "reopened by the system for something else", cards: [delivered({ reopenedActor: "system" })], landed: { answer: true } },
  { name: "the store refuses to close", cards: [delivered()], landed: { answer: true, settle: "refuse" } },
  { name: "closing fails", cards: [delivered()], landed: { answer: true, settle: "throw" } },
  { name: "landed card under a full cap", cards: [card("z", { priority: 4 }), delivered()], cap: { max: 1 }, landed: { answer: true } },
];

const night = (extra: Record<string, unknown> = {}) => ({ nightMode: true, nightModeStartedAt: hoursFromNow(-1), ...extra });
const NIGHT: Scenario[] = [
  { name: "night dispatches on a free machine", cards: [card("a")], settings: night(), capacity: quiet },
  { name: "night waits for a person", cards: [card("a")], settings: night(), capacity: quiet, humanSessions: 2, ticks: 2 },
  { name: "night waits for one session", cards: [card("a")], settings: night(), capacity: quiet, humanSessions: 1 },
  { name: "night waits for the load", cards: [card("a")], settings: night(), capacity: { load1: 12, cores: 8 } },
  { name: "night without a probe", cards: [card("a")], settings: night() },
  { name: "night expires and switches off", cards: [card("a")], settings: night({ nightModeUntil: hhmm(-1), nightModeStartedAt: hoursFromNow(-3) }), capacity: quiet, ticks: 2 },
  { name: "night still before its end", cards: [card("a")], settings: night({ nightModeUntil: hhmm(2) }), capacity: quiet },
  { name: "night with an unreadable end", cards: [card("a")], settings: night({ nightModeUntil: "soon" }), capacity: quiet },
];

const resources = { mode: "resources", budgetShare: 0.7 };
const sample = (extra: Record<string, unknown> = {}) => ({ cores: 16, totalMemGB: 64, ourCoreUnits: 0, otherCoreUnits: 0, ourMemGB: 0, availableMemGB: 48, running: 0, ...extra });
const RESOURCES: Scenario[] = [
  { name: "resources: one start per spacing", cards: [card("a"), card("b"), card("c")], cap: { max: 1, ...resources }, budget: { sample: sample() }, ticks: 2 },
  { name: "resources: without a sample only the ramp", cards: [card("a"), card("b")], cap: resources, budget: { sample: null } },
  { name: "resources: cpu over budget", cards: [card("a"), card("b")], cap: resources, budget: { sample: sample({ ourCoreUnits: 15, running: 3 }) }, ticks: 3 },
  { name: "resources: memory over budget", cards: [card("a"), card("b")], cap: resources, budget: { sample: sample({ ourMemGB: 44, availableMemGB: 2, running: 2 }) }, ticks: 3 },
  { name: "resources: the first agent passes a loaded machine", cards: [card("a"), card("b")], cap: resources, budget: { sample: sample({ ourCoreUnits: 15, otherCoreUnits: 15, availableMemGB: 1 }) }, ticks: 2 },
  { name: "resources: a heavy card waits for the first seat", cards: [card("a", { dispatchWeight: "heavy" }), card("b")], cap: resources, budget: { sample: sample({ availableMemGB: 1, ourMemGB: 40, running: 1 }) }, ticks: 2 },
  { name: "resources: memory floor", cards: [card("a")], cap: resources, budget: { sample: sample() }, floor: { reason: "Memoria quasi finita: 2 GB", kind: "memory", memoryFirstCardExempt: false, startGB: 7 }, ticks: 3 },
  { name: "resources: floor exemption for one card", cards: [card("a"), card("b")], cap: resources, budget: { sample: sample() }, floor: { reason: null, kind: null, memoryFirstCardExempt: true }, ticks: 2 },
  { name: "count mode ignores the budget", cards: [card("a"), card("b")], budget: { sample: sample({ ourCoreUnits: 15, running: 3 }) } },
  { name: "memory warm-up gets no thread line", cards: [card("a")], floor: { reason: "warming up", kind: "memory_warmup", memoryFirstCardExempt: false }, ticks: 2 },
  { name: "a light card passes the memory floor", cards: [card("a", { dispatchWeight: "light" }), card("b")], floor: (_t, hold) => (hold.cardGB > 2 ? { reason: "Memoria quasi finita: 2 GB", kind: "memory", memoryFirstCardExempt: false } : null) },
  { name: "the floor lifts", cards: [card("a"), card("b")], cap: { max: 1 }, floor: (t) => (t === 0 ? { reason: "Disco quasi pieno: 3 GB", kind: "disk", memoryFirstCardExempt: false } : null), ticks: 2 },
];

const cloud = (extra: Partial<overflow.OverflowMachine> = {}): overflow.OverflowMachine => ({ id: CLOUD, name: "Cloud Claude", kind: "cloud", online: true, capabilities: { os: "linux", tools: [], secrets: [] }, ...extra });
const pc = (extra: Partial<overflow.OverflowMachine> = {}): overflow.OverflowMachine => ({ id: PC, name: "PC Windows", kind: "node", online: true, ...extra });
const both = [cloud(), pc()];
const memory = { reason: "Memoria quasi finita: 2 GB", kind: "memory", memoryFirstCardExempt: false };
const over = (name: string, extra: Partial<Scenario> = {}): Scenario => ({ name, cards: [card("a")], machines: both, ticks: 2, settings: { dispatchUseWorktree: false }, ...extra });
const OVERFLOW: Scenario[] = [
  over("overflow: a free node takes the card"),
  over("overflow: first round waits for the origin", { ticks: 1 }),
  over("overflow: cloud first on a fresh quota", { cloudQuota: "ok" }),
  over("overflow: quota over leaves the node", { cloudQuota: "over" }),
  over("overflow: no credit", { machines: [cloud()], cloudCredit: false }),
  over("overflow: not a GitHub origin", { machines: [cloud()], github: false }),
  over("overflow: no origin", { origin: false }),
  over("overflow: the memory floor does not hold a moved card", { floor: memory }),
  over("overflow: two cards a round to one machine", { cards: [card("a"), card("b"), card("c"), card("d"), card("e")], machines: [cloud()], ticks: 3 }),
  over("overflow: seats run out", { cards: [card("a"), card("b"), card("c")], machines: [pc({ slots: 1 })], cap: { max: 1 }, ticks: 3 }),
  over("overflow: mac first keeps the card", { settings: { dispatchPlacement: "mac_first" } }),
  over("overflow: mac first moves a held card", { settings: { dispatchPlacement: "mac_first" }, floor: memory }),
  over("overflow: board switch off", { settings: { dispatchOverflow: false } }),
  over("overflow: board stays local", { settings: { dispatchStayLocal: true } }),
  over("overflow: cards bound here", { cards: [card("a", { stayLocal: true }), card("b", { planFirst: true }), card("c", { agentId: "ag" }), card("d", { claudeTaskId: "node-run:x" })] }),
  over("overflow: sleeping node is woken, not assigned", { floor: memory, machines: [pc({ online: false, wakeable: true })], ticks: 3 }),
  over("overflow: failed wake", { floor: memory, machines: [pc({ online: false, wakeable: true })], wakeHook: false, ticks: 3 }),
  over("overflow: offline node", { floor: memory, machines: [pc({ online: false })] }),
  over("overflow: a branch is pushed first", { floor: memory, cards: [card("a", { priorBranch: "topic/a" })], ticks: 3 }),
  over("overflow: a branch that cannot be pushed", { floor: memory, cards: [card("a", { priorBranch: "topic/a" })], push: "fail", ticks: 3 }),
  over("overflow: a branch that exists nowhere", { floor: memory, cards: [card("a", { priorBranch: "topic/a" })], push: "nowhere", ticks: 4 }),
  over("overflow: cloud refused for the repository", { floor: memory, machines: [cloud()], cloudRefusal: true }),
  over("overflow: cloud paced", { floor: memory, machines: [cloud()], cloudPaced: "the cloud is over its pace" }),
  over("overflow: codex model skips the cloud", { floor: memory, cards: [card("a", { model: "codex:gpt-5" })], machines: [cloud()] }),
  over("overflow: mac-only text stays with a line", { floor: memory, cards: [card("a", { description: "read ~/Library/x" })], ticks: 3 }),
  over("overflow: classifier frees the card", { floor: memory, cards: [card("a", { description: "read ~/Library/x" })], localFiles: false, ticks: 4 }),
  over("overflow: classifier pins the card", { floor: memory, cards: [card("a", { description: "read ~/Library/x" })], localFiles: true, localCaps: { os: "macos", tools: [], secrets: [] }, ticks: 4 }),
  over("overflow: classifier silent", { floor: memory, cards: [card("a", { description: "read ~/Library/x" })], localFiles: null, ticks: 3 }),
  over("overflow: missing capability moves", { cards: [card("a", { requires: ["os:linux"] })], localCaps: { os: "macos", tools: [], secrets: [] }, ticks: 3 }),
  over("overflow: missing capability waits", { cards: [card("a", { requires: ["tool:nothing"] })], localCaps: { os: "macos", tools: [], secrets: [] }, ticks: 3 }),
  over("pinned: drained machine reassigns", { cards: [card("a", { machineId: PC })], machines: [cloud(), pc({ slots: 0 })] }),
  over("pinned: drained with nowhere else comes back", { cards: [card("a", { machineId: PC })], machines: [pc({ slots: 0 })] }),
  over("pinned: full machine waits", { cards: [card("a", { machineId: PC }), card("x", { machineId: PC, status: "in_progress" })], machines: [pc({ slots: 1 })] }),
  over("pinned: a silent node keeps a card that names it", { cards: [card("a", { machineId: PC, description: "on PC Windows" })], machines: [cloud(), pc({ online: false, lastHeartbeatMs: 1 })] }),
  over("pinned: remote card starts on its node", { cards: [card("a", { machineId: PC })], ticks: 1 }),
  over("pinned: full disk holds a remote card", { cards: [card("a", { machineId: PC })], floor: { reason: "Disco quasi pieno: 3 GB", kind: "disk", memoryFirstCardExempt: false } }),
  over("pinned: day cap holds a remote card", { cards: [card("a", { machineId: PC })], spend: { perDayCents: 1, cents24h: 5 } }),
  over("pinned: stay local drops the leftover machine", { cards: [card("a", { machineId: PC, stayLocal: true })], ticks: 1 }),
  over("steal: a placed card leaves a full machine", { cards: [card("a", { machineId: PC, overflowedAt: hoursFromNow(-1) }), card("x", { machineId: PC, status: "in_progress" })], machines: [cloud(), pc({ slots: 1 })] }),
  over("steal: not before its time", { cards: [card("a", { machineId: PC, overflowedAt: hoursFromNow(0) }), card("x", { machineId: PC, status: "in_progress" })], machines: [cloud(), pc({ slots: 1 })] }),
];

const ERRORS: Scenario[] = [
  over("the machine list fails", { fails: ["machines"], floor: memory }),
  over("the machine list fails for a pinned card", { cards: [card("a", { machineId: PC })], fails: ["machines"] }),
  over("the move fails", { fails: ["move"], floor: memory }),
  over("the origin lookup fails", { fails: ["origin"], floor: memory, ticks: 3 }),
  over("the branch push throws", { cards: [card("a", { priorBranch: "topic/a" })], fails: ["push"], floor: memory, ticks: 3 }),
  over("the classifier fails", { cards: [card("a", { description: "read ~/Library/x" })], fails: ["classify"], floor: memory, ticks: 3 }),
];

export function tickCases(driver: Driver): void {
  for (const [group, scenarios] of [["spend cap", SPEND], ["project pause", PAUSE], ["landed delivery", LANDED], ["night mode", NIGHT], ["admission by resources", RESOURCES], ["overflow", OVERFLOW], ["overflow errors", ERRORS]] as const) {
    describe(group, () => { for (const s of scenarios) compare(driver, s); });
  }
}
