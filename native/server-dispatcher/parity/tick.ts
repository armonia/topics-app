/**
 * Dispatch passes of the Rust dispatcher (fake store) held to what Bun's (real
 * `TaskService`) did over the same board: spend cap, project pause, landed
 * delivery, night mode, "by resources" admission and the overflow.
 *
 * What sits behind a port is not the dispatcher's: Rust asks for it over the
 * driver (`Driver.answer`) and gets the answer Bun's function gave, its
 * question held to the recorded one. What is compared is what the dispatcher did
 * with the answers: rows, threads, log lines and outside calls.
 */
import { describe, expect, test } from "bun:test";
import { admissionVerdict, budgetShare, capMode, estimatedAgentCost, machineBudget, reservedCost } from "../../../shared/board";
import type { Driver } from "../driver";
import { cases } from "./cases";
import { ruled } from "./ruled";

/** The rules of the host that were Bun's own code, not the fake's script: replayed. */
const RECORDED = ["reopenedByMainRed", "decideNight", "deadlineFrom", "publishDispatchBlock", "setMemoryWait", "effectiveDispatchCap", "machineBudgetMessage", "cardPriceGB", "reservationPerCard", "reservedMemGB", "overflowEligible", "macOnlyMatch", "needsMacBridge", "effectiveRequires", "machineFitsRequires", "effectiveSlots", "machineForbidden", "machineLacksModel", "machineMute", "pinBoundReason", "pickOverflowMachine", "pickReassignTarget", "pickNodeToWake", "withSent", "noteSent", "pinBoundNote", "reassignNote", "textHoldNote", "verdictHoldNote", "overflowNote", "missingCapabilities", "capabilityWaitReason", "carriedBranch", "predictCardMb", "nodeBlocked", "wakeHasFailed", "wakeFailed", "wakeProbeDue", "wakeProbeBegin", "wakeProbeSettle", "wakeProbeNextAt", "setNodeWaking", "setCloudPaceHold", "setCloudRefusalHold"];

/** A machine of the overflow, as `dispatch-overflow.ts` shaped it. */
interface OverflowMachine {
  id: string; name: string; kind: "cloud" | "node"; online: boolean;
  wakeable?: boolean; slots?: number; refused?: boolean; lastHeartbeatMs?: number;
  capabilities?: { os: string; tools: string[]; secrets: string[] };
}

const PID = "p";
const NOWHERE = cases.take("branch nowhere");
const MAIN_RED_REOPEN_NOTE = cases.take("main red note");
const LOCAL = "mac";
const CLOUD = "cloud-claude";
const PC = "pc";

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
  machines?: OverflowMachine[];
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

/** The hosts and rules of one pass. */
function world(s: Scenario) {
  const calls: unknown[] = [];
  const state = { tick: -1 };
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
    if (s.push === "nowhere") return { ok: false as const, reason: NOWHERE };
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
  /** Rule by rule, the answer Rust gets. */
  const rules: Record<string, (...a: any[]) => unknown> = {
    ...Object.fromEntries(RECORDED.map((name) => [name, (...a: unknown[]) => ruled(cases, `tick ${s.name}: ${name}`, a)])),
    beforeTick: () => { state.tick++; return null; },
    resourceBlock,
    getSpendCaps: () => { try { return caps(); } catch (e) { return { throw: (e as Error).message }; } },
    agentSpend: () => { try { return spend(); } catch (e) { return { throw: (e as Error).message }; } },
    agentSpendClearsAt: () => s.spend?.clearsAt ?? null,
    projectPaused: () => !!s.paused,
    hasDeliveryLanded: () => !!s.landed,
    deliveryLanded: (repo: string, commit: string) => { calls.push(["deliveryLanded", repo, commit]); try { return landed(); } catch (e) { return { throw: (e as Error).message }; } },
    mainIsRed: () => s.landed?.mainRed ?? null,
    settleLanded: (args: never) => { try { return settle(args); } catch (e) { return { throw: (e as Error).message }; } },
    stopCardProcesses: (id: string) => { calls.push(["stopCardProcesses", id]); return true; },
    humanSessionsLive: () => s.humanSessions ?? 0,
    budgetSample: () => s.budget?.sample ?? null,
    agentCostSamples: () => s.budget?.costs ?? [],
    activeFrozenCount: () => 0,
    capInResourcesMode: (cap: never) => capMode(cap) === "resources",
    budgetShare: (cap: never) => budgetShare(cap),
    estimatedAgentCost: (samples: number[]) => estimatedAgentCost(samples),
    reservedCoreUnits: (launches: number[], cost: never, now: number) => reservedCost(launches, cost, now).coreUnits,
    admissionVerdict: (sample: never, share: number, cost: never, gate: never) => admissionVerdict(sample, share, cost, gate),
    usableMemGB: (sample: never, share: number) => machineBudget(sample, share).usableMemGB,

    homeDir: () => "/home/u",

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
    carried_branch: (task: never, skip: string[]) => ({ ok: ruled(cases, `tick ${s.name}: node.carried_branch`, [task, skip]) }),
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
  };
}

const boardSettings = (s: Scenario) => ({ autoDispatch: true, dispatchUseWorktree: false, dispatchRetryCap: 2, ...s.settings });
const capOf = (s: Scenario) => ({ auto: false, max: 10, ...s.cap });
const statusLine = /^[a-z_]+→[a-z_]+$/;

async function rust(driver: Driver, s: Scenario) {
  const settings = boardSettings(s);
  const w = world(s);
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
  };
}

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
    expect(steady(perCard(await rust(driver, s)))).toEqual(cases.take(`tick: ${s.name}`));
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
