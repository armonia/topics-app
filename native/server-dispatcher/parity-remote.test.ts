/**
 * The Rust remote lane against Bun's: one fake world (cards, node, host), the
 * same scenario into both, the same trace of calls and the same final state.
 *
 *   cargo build --manifest-path native/server-dispatcher/Cargo.toml
 *   bun test ./native/server-dispatcher/parity-remote.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { join } from "node:path";
import { createRemoteNodeLane, type RemoteNodeHost, type RemoteRunSlot } from "../../server/services/task-dispatcher-remote-node";
import { emptyRunBlocks } from "../../server/services/task-dispatcher-remote-node-empty";
import { assertRunBodyFits, NodeError } from "../../server/services/node-client";
import { createRunWithBundle } from "../../server/services/node-bundle-ladder";
import { lastRoundAt, nodeRunDescription, withNodeRunLanguage } from "../../server/services/node-run-brief";
import { observeRun } from "../../server/services/node-run-stall";
import { NO_PICTURES_NOTE, picturelessRounds } from "../../server/services/cloud-visual-proof";
import { hasLatePersonComment } from "../../server/services/node-late-comment";
import { hangBreaker, wakeBreaker } from "../../server/services/wake-breaker";
import { isPersonWord, nodePreReviewBounces, nodePreReviewExhaustedReason, nodePreReviewRedMessage, reopenedByMainRed } from "../../server/services/red-bounce";
import { isModelUnavailable, namesMacOnlyPaths } from "../../server/services/dispatch-overflow";
import { missingCapabilities } from "../../server/services/machine-capabilities";
import { carriedBranch } from "../../server/services/branch-on-origin";
import { cloudPaceReleaseMs } from "../../server/services/task-dispatcher-remote-node";
import { parseCloudWeeklyLimit } from "../../server/lib/cloud-weekly-limit";
import { resetProviderHoldStore, setProviderHold } from "../../server/lib/provider-hold";
import { deviceTimeZone } from "../../server/lib/device-time-zone";
import { isPersonSpeech, isThreadSpeech, pendingQuestionComment } from "../../shared/board";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const NOW = Date.parse("2026-01-15T12:00:00.000Z");
const ABSENT = Symbol("absent");
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

interface Scenario {
  cards: Any[];
  comments?: Record<string, Any[]>;
  runs?: Record<string, { runId: string; open?: boolean }>;
  slots?: Record<string, Any>;
  /** Port name -> answers consumed in order; the last one repeats. `{ throws }` throws. */
  answers?: Record<string, Any[]>;
  absent?: string[];
  ops: Array<[string, ...Any[]]>;
}

function world(s: Scenario) {
  const trace: Any[] = [];
  const cards = new Map<string, Any>(s.cards.map((c) => [c.id, clone(c)]));
  const comments = new Map<string, Any[]>(Object.entries(clone(s.comments ?? {})));
  const runs = new Map<string, Any>(Object.entries(clone(s.runs ?? {})));
  const inFlight = new Map<string, RemoteRunSlot>(Object.entries(clone(s.slots ?? {}) as Record<string, Any>).map(([id, slot]) => {
    if (slot.node) slot.node.seen = new Set(slot.node.seen ?? []);
    return [id, slot];
  }));
  const queues = new Map<string, Any[]>(Object.entries(s.answers ?? {}).map(([k, v]) => [k, [...v]]));
  let nextRun = 100;
  let tick = 0;
  const note = (name: string, ...args: Any[]) => { trace.push(clone([name, ...args])); };
  /** The scripted answer of a port, or `fallback`. */
  const answer = (name: string, fallback: Any): Any => {
    const q = queues.get(name);
    if (!q?.length) return fallback;
    const next = q.length > 1 ? q.shift() : q[0];
    if (next?.throws !== undefined) {
      const t = next.throws;
      throw typeof t === "string" ? new Error(t) : new NodeError(t.reason, t.message ?? t.reason, t.status ?? null);
    }
    return clone(next);
  };
  const traced = (name: string, fallback: (...a: Any[]) => Any = () => null) => (...args: Any[]) => {
    note(name, ...args);
    return answer(name, fallback(...args));
  };
  const quiet = (name: string, fallback: Any) => () => answer(name, fallback);
  const task = (id: string) => cards.get(id);
  const patchCard = (id: string, patch: Any) => {
    const card = { ...task(id), ...patch };
    cards.set(id, card);
    return clone(card);
  };
  const has = (name: string) => !s.absent?.includes(name);
  const optional = (name: string, fn: (...a: Any[]) => Any) => (...args: Any[]) => (has(name) ? fn(...args) : ABSENT);

  const p: Record<string, (...a: Any[]) => Any> = {
    has_client: () => has("client"),
    now_ms: () => NOW,
    wall_ms: () => NOW,
    log: (msg, err) => note("log", msg, err ?? null),
    emit: (t) => note("emit", t.id, t.status),
    broadcast: (m) => note("broadcast", m),
    release_and_emit: traced("release_and_emit", (a) =>
      patchCard(a.taskId, a.keepStatus ? {} : { status: a.requeue ? "todo" : a.parkState ? "backlog" : task(a.taskId).status, ...(a.parkState ? { dispatchState: a.parkState } : {}) })),
    defer_wait: traced("defer_wait", (id) => patchCard(id, { status: "todo", dispatchState: "waiting" })),
    delegated_policy_for_task: quiet("delegated_policy_for_task", null),
    record_delegated_phase: traced("record_delegated_phase", () => 1),
    capabilities_of: quiet("capabilities_of", null),
    block_publish: traced("block_publish"),
    seat_elsewhere: quiet("seat_elsewhere", null),
    machine_fits_elsewhere: quiet("machine_fits_elsewhere", null),
    picture_machine_exists: quiet("picture_machine_exists", null),
    pictureless_rounds: (cs) => picturelessRounds(cs, isPersonWord),
    has_media_save: () => has("save_node_media"),
    save_node_media: (taskId, commentId, nodePath, bytes) => {
      note("save_node_media", taskId, commentId, nodePath, Array.from(bytes));
      return answer("save_node_media", `/media/${commentId}/${nodePath.split("/").pop()}`);
    },
    has_work_ref_check: () => has("work_ref_before_review"),
    work_ref_before_review: traced("work_ref_before_review"),
    capture_delivery: optional("capture_delivery", traced("capture_delivery", () => true)),
    measure_delivery: optional("measure_delivery", traced("measure_delivery")),
    prove_delivery: optional("prove_delivery", traced("prove_delivery")),
    has_publish_delivery: () => has("publish_delivery"),
    publish_delivery: optional("publish_delivery", traced("publish_delivery")),
    has_measure_red: () => has("measure_delivery_red"),
    measure_delivery_red: traced("measure_delivery_red"),
    measure_ceiling_ms: () => null,

    get_task: (id) => (task(id) ? clone({ task: task(id), comments: comments.get(id) ?? [] }) : null),
    node_run_of: (id) => runs.get(id)?.runId ?? null,
    start_work: (id) => { note("start_work", id); return task(id) ? patchCard(id, { workSince: new Date(NOW).toISOString() }) : null; },
    book_work: (id, wentOn) => { note("book_work", id, wentOn); return null; },
    stop_work: (id, lastAliveAt) => {
      note("stop_work", id, lastAliveAt ?? null);
      if (!task(id)?.workSince) return null;
      const { workSince: _since, ...card } = task(id);
      cards.set(id, card);
      return clone(card);
    },
    set_node_run: (id, runId, briefedAt) => {
      note("set_node_run", id, runId ?? null, briefedAt ?? null);
      answer("set_node_run", null);
      if (runId) runs.set(id, { runId, open: true, briefedAt }); else runs.delete(id);
    },
    node_run_briefed_at: (id) => runs.get(id)?.briefedAt ?? null,
    node_run_is_open: (id) => !!runs.get(id)?.open,
    close_node_run: (id) => { note("close_node_run", id); const r = runs.get(id); if (r) r.open = false; },
    set_dispatch_state: traced("set_dispatch_state", (a) => patchCard(a.taskId, { dispatchState: a.state, dispatchError: a.error ?? null })),
    add_comment: (a) => {
      note("add_comment", a);
      answer("add_comment", null);
      comments.set(a.taskId, [...(comments.get(a.taskId) ?? []), { id: `local${++tick}`, author: a.author, content: a.content, kind: a.kind ?? "comment", messageId: a.messageId ?? null, createdAt: new Date(NOW + tick).toISOString() }]);
    },
    update: traced("update", (a) => patchCard(a.taskId, a.patch)),
    project_paused: quiet("project_paused", false),
    is_archived: quiet("is_archived", false),
    raise_agent_usage: traced("raise_agent_usage", (a) => clone(task(a.taskId))),
    remember_attempt_branch: traced("remember_attempt_branch"),
    set_delivery_branch: traced("set_delivery_branch"),
    record_delivery: traced("record_delivery", (a) => { patchCard(a.taskId, { deliveryBranch: a.branch, deliveryCommit: a.commit }); return null; }),
    deliver_to_review_by_system: traced("deliver_to_review_by_system", (a) => patchCard(a.taskId, { status: "review", dispatchState: "delivered" })),
    claim_interruption: traced("claim_interruption"),
    retired_node_runs: quiet("retired_node_runs", []),
    settle_landed: traced("settle_landed", (a) => patchCard(a.taskId, { status: "done" })),

    slot: (id) => { const slot = inFlight.get(id); return slot ? plainSlot(slot) : null; },
    slots: () => [...inFlight].map(([id, slot]) => [id, plainSlot(slot)]),
    set_slot_node: (id, node) => { const slot = inFlight.get(id); if (slot) slot.node = { ...clone(node), seen: new Set(node.seen) }; },
    delete_slot: (id) => { inFlight.delete(id); },
    begin_run: (id, key) => { note("begin_run", id, key); const runId = ++nextRun; inFlight.set(id, { runId, sessionKey: key }); return runId; },
    end_run: (id, runId) => { note("end_run", id, runId); if (inFlight.get(id)?.runId === runId) inFlight.delete(id); },
    owns_run: (id, runId) => answer("owns_run", inFlight.get(id)?.runId === runId),
    bind_run_session: (id, runId, key) => { note("bind_run_session", id, runId, key); const slot = inFlight.get(id); if (slot?.runId === runId) slot.sessionKey = key; },

    base_url_of: quiet("base_url_of", "http://node.invalid"),
    token_of: quiet("token_of", "tok"),
    delegated_token_of: quiet("delegated_token_of", "guest-tok"),
    name_of: (m) => `Node ${m}`,
    local_machine_id: () => "here",
    project_path_of: () => "/repo",
    skips_git_identity: quiet("skips_git_identity", false),
    block_cloud_account: traced("block_cloud_account", () => false),
    cloud_pace_hold: quiet("cloud_pace_hold", null),
    cloud_pace_release_ms: () => cloudPaceReleaseMs(),
    origin_url_of: quiet("origin_url_of", "git@example.invalid:x/y.git"),
    has_git_identity: () => has("git_identity_of"),
    git_identity_of: quiet("git_identity_of", { name: "N", email: "n@example.invalid" }),
    ensure_branch_on_origin: optional("ensure_branch_on_origin", traced("ensure_branch_on_origin", () => ({ ok: true }))),
    bundle_branch: traced("bundle_branch", () => [1, 2, 3]),
    create_run_with_bundle: optional("bundle_branch", async (input, projectId, branch) => createRunWithBundle(
      async (reach) => { const b = p.bundle_branch!(projectId, branch, reach); return b ? new Uint8Array(b) : null; },
      async (b64) => { const body = { ...input.body, branchBundle: b64 }; assertRunBodyFits(body); return p.create_run!({ ...input, body }); },
    )),
    create_run: traced("create_run", () => ({ runId: "r1" })),
    read_run: traced("read_run", () => report({})),
    fetch_bundle: traced("fetch_bundle", () => [7, 7]),
    has_fetch_media: () => has("fetch_media"),
    fetch_media: traced("fetch_media", () => [9]),
    cancel_run: traced("cancel_run"),
    plant_branch: (input, bundle) => {
      note("plant_branch", input, bundle ? Array.from(bundle) : null);
      return answer("plant_branch", { planted: true, commit: "c".repeat(40), commitCount: 2, reason: null });
    },
    run_node_hook: traced("run_node_hook", () => ({ ok: true })),
    declares_deliver_hook: quiet("declares_deliver_hook", true),
    run_deliver_hook: traced("run_deliver_hook", () => ({ ok: true })),
    assert_run_body_fits: (body) => assertRunBodyFits(body),
    node_run_description: (_project, description, thread, bar) => withNodeRunLanguage(nodeRunDescription(description, thread, bar), undefined),
    observe_run: (watch, rep, now, launchedAt) => observeRun(watch ?? undefined, rep, { now, launchedAt }),
    has_late_person_comment: (cs, briefedAt) => hasLatePersonComment(cs, briefedAt),
    last_round_at: (cs) => lastRoundAt(cs) ?? null,
    breaker_open_until: (which, m) => breaker(which).openUntil(m),
    breaker_alive: (which, m) => breaker(which).alive(m),
    breaker_failure: (which, m) => breaker(which).failure(m),
    breaker_success: (which, m) => breaker(which).success(m),
    parse_cloud_weekly_limit: (text) => parseCloudWeeklyLimit(text),
    set_provider_hold: (hold) => { setProviderHold(hold); },
    is_model_unavailable: (why) => isModelUnavailable(why),
    carried_branch: (t, skip) => carriedBranch(t, new Set(skip)),
    is_person_speech: (c) => isPersonSpeech(c),
    is_thread_speech: (c) => isThreadSpeech(c),
    node_pre_review_bounces: (cs) => nodePreReviewBounces(cs),
    node_pre_review_red_message: (round, red) => nodePreReviewRedMessage(round, red),
    node_pre_review_exhausted_reason: (name, red) => nodePreReviewExhaustedReason(name, red),
    hour_label: (ms) => new Date(ms).toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit", timeZone: deviceTimeZone() }),
    has_pending_question: (cs) => !!pendingQuestionComment(cs),
    reopened_by_main_red: (cs) => reopenedByMainRed(cs),
    names_mac_only_paths: (text, description) => namesMacOnlyPaths({ text, description }),
    lacks_capabilities: (caps, reported) => missingCapabilities(caps, reported).length > 0,
    has_delivery_landed: () => has("delivery_landed"),
    delivery_landed: traced("delivery_landed", () => false),
    repo_path_of_task: () => "/repo",
    main_is_red: traced("main_is_red", () => true),
  };
  const state = () => clone({
    cards: [...cards], comments: [...comments], runs: [...runs].map(([id, r]) => [id, r.runId, !!r.open]),
    slots: [...inFlight].map(([id, slot]) => [id, slot.sessionKey, slot.node ? comparableNode(plainSlot(slot).node) : null]),
  });
  return { p, trace, inFlight, state, cards, has };
}

const plainSlot = (slot: Any) => clone({ runId: slot.runId, sessionKey: slot.sessionKey, node: slot.node ? { ...slot.node, seen: [...slot.node.seen] } : null });
const comparableNode = (n: Any) => ({ machineId: n.machineId, baseUrl: n.baseUrl, token: n.token, runId: n.runId, fails: n.fails, seen: [...n.seen].sort(), primed: n.primed, delegation: n.delegation ?? null, cancelPending: !!n.cancelPending, briefedAt: n.briefedAt ?? null });
const breaker = (which: string) => (which === "wake" ? wakeBreaker : hangBreaker);

/** Bun's lane over the same world. */
function bunLane(w: ReturnType<typeof world>) {
  const p = w.p as Any;
  const later = (name: string) => async (...a: Any[]) => p[name](...a);
  const when = (name: string, value: unknown) => (w.has(name) ? value : undefined);
  const client = {
    createRun: later("create_run"), readRun: later("read_run"), cancelRun: later("cancel_run"),
    fetchBundle: async (i: Any) => { const b = p.fetch_bundle(i); return b === null ? { empty: true } : { empty: false, bytes: new Uint8Array(b) }; },
    fetchMedia: when("fetch_media", async (i: Any) => { const b = p.fetch_media(i); return b === null ? null : new Uint8Array(b); }),
    baseUrlOf: p.base_url_of, tokenOf: p.token_of, delegatedTokenOf: p.delegated_token_of, nameOf: p.name_of, localMachineId: p.local_machine_id,
    originUrlOf: later("origin_url_of"), gitIdentityOf: when("git_identity_of", later("git_identity_of")), skipsGitIdentity: p.skips_git_identity,
    cloudPaceHold: p.cloud_pace_hold, projectPathOf: p.project_path_of, blockCloudAccount: p.block_cloud_account,
    plantBranch: async ({ bundle, ...input }: Any) => p.plant_branch(input, bundle),
    ensureBranchOnOrigin: when("ensure_branch_on_origin", async (i: Any) => p.ensure_branch_on_origin(i.projectId, i.branch)),
    bundleBranch: when("bundle_branch", async (i: Any) => { const b = p.bundle_branch(i.projectId, i.branch, i.reach); return b ? new Uint8Array(b) : null; }),
    hooks: {
      run: async (event: string, payload: Any) => (event === "node-run" ? p.run_node_hook(payload.machine_id, payload) : p.run_deliver_hook(payload)),
      declares: () => p.declares_deliver_hook(),
    },
  };
  const svc = {
    get: (id: string) => p.get_task(id), nodeRunOf: p.node_run_of,
    startWork: (a: Any) => p.start_work(a.taskId),
    bookWork: (a: Any) => p.book_work(a.taskId, a.wentOn ?? false),
    stopWork: (a: Any) => p.stop_work(a.taskId, a.lastAliveAt ?? null),
    setNodeRun: (id: string, runId: string | null, briefedAt?: string) => p.set_node_run(id, runId, briefedAt),
    nodeRunBriefedAt: p.node_run_briefed_at, nodeRunIsOpen: p.node_run_is_open, closeNodeRun: p.close_node_run,
    setDispatchState: p.set_dispatch_state, addComment: p.add_comment, update: p.update, projectPaused: p.project_paused, isArchived: p.is_archived,
    raiseAgentUsage: p.raise_agent_usage, rememberAttemptBranch: p.remember_attempt_branch, setDeliveryBranch: p.set_delivery_branch, recordDelivery: p.record_delivery,
    deliverToReviewBySystem: p.deliver_to_review_by_system, claimInterruption: p.claim_interruption, retiredNodeRuns: p.retired_node_runs,
    settleLanded: p.settle_landed, release: p.release_and_emit,
    // No card here is held by a person.
    isHeld: () => false,
  };
  const host = {
    client: w.has("client") ? client : undefined,
    svc, inFlight: w.inFlight, broadcast: p.broadcast, emit: p.emit,
    log: (msg: string, err?: Any) => p.log(msg, err === undefined ? null : err?.message ?? String(err)),
    beginRun: p.begin_run, endRun: p.end_run, ownsRun: p.owns_run, bindRunSession: p.bind_run_session,
    releaseAndEmit: p.release_and_emit,
    deferWait: (id: string, why: string, minutes?: number, source?: string) => p.defer_wait(id, why, minutes ?? null, source),
    delegatedPolicyForTask: p.delegated_policy_for_task, recordDelegatedPhase: p.record_delegated_phase,
    capabilitiesOf: p.capabilities_of, blockPublish: p.block_publish,
    seatElsewhere: (t: Any, skip: string[]) => p.seat_elsewhere(t, skip),
    machineFitsElsewhere: (t: Any, skip: string[]) => p.machine_fits_elsewhere(t, skip) ?? true,
    pictureMachineExists: (t: Any, skip: string[]) => p.picture_machine_exists(t, skip) ?? true,
    saveNodeMedia: when("save_node_media", (i: Any) => p.save_node_media(i.taskId, i.commentId, i.nodePath, i.bytes)),
    workRefBeforeReview: when("work_ref_before_review", later("work_ref_before_review")),
    captureDelivery: when("capture_delivery", later("capture_delivery")),
    measureDelivery: when("measure_delivery", later("measure_delivery")),
    proveDelivery: when("prove_delivery", later("prove_delivery")),
    publishDelivery: when("publish_delivery", later("publish_delivery")),
    measureDeliveryRed: when("measure_delivery_red", async (id: string, opts: Any) => {
      const red = p.measure_delivery_red(id, opts.waitCeilingMs);
      opts.onSlot();
      return red === false ? undefined : red;
    }),
    deliveryLanded: when("delivery_landed", later("delivery_landed")),
    repoPathOfTask: p.repo_path_of_task, mainIsRed: later("main_is_red"),
  } as unknown as RemoteNodeHost;
  const lane = createRemoteNodeLane(host);
  return async (op: string, args: Any[]): Promise<Any> => {
    const [id, extra] = args;
    switch (op) {
      case "launch": {
        const launch = lane.remoteLaunch(id, extra);
        return launch ? launch.then(() => "done", (e) => `error: ${e.message}`) : "local";
      }
      case "poll": await lane.poll(); return null;
      case "after_restart": return lane.queueAfterRestart(clone(w.cards.get(id)));
      case "cancel": return lane.cancelTask(id);
      case "park": return lane.parkRun(id, extra);
      case "retire_previous": return lane.retirePreviousRun(clone(w.cards.get(id)));
      case "bury": lane.buryRun(id, w.inFlight.get(id)!.node!); return null;
      case "sweep": return lane.sweepVerdict(w.inFlight.get(id)!);
      case "runs_on": return lane.runsOn(id);
      case "launches": return lane.launchesInFlight();
      case "measuring": return lane.measuringIds();
      default: throw new Error(op);
    }
  };
}

// ── the Rust side ────────────────────────────────────────────────────────────

let child: Any;
let nextLine: () => Promise<string>;
beforeAll(() => {
  setSystemTime(new Date(NOW));
  child = Bun.spawn([join(import.meta.dir, "target/debug", process.platform === "win32" ? "remote_driver.exe" : "remote_driver")], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  nextLine = async () => {
    for (;;) {
      const at = buffered.indexOf("\n");
      if (at >= 0) { const line = buffered.slice(0, at); buffered = buffered.slice(at + 1); return line; }
      const { value, done } = await reader.read();
      if (done) throw new Error("the remote driver ended");
      buffered += decoder.decode(value, { stream: true });
    }
  };
});
afterAll(() => { child?.kill(); setSystemTime(); });

function send(value: unknown) {
  child.stdin.write(`${JSON.stringify(value)}\n`);
  child.stdin.flush();
}

async function rust(w: ReturnType<typeof world>, op: string, args: Any[]): Promise<Any> {
  send({ op, args });
  for (;;) {
    const line = JSON.parse(await nextLine());
    if (!("port" in line)) return line.done;
    const fn = w.p[line.port];
    if (!fn) throw new Error(`no port ${line.port}`);
    let reply: Any;
    try {
      const out = await fn(...line.args);
      reply = out === ABSENT ? { absent: true } : { ok: out ?? null };
    } catch (e: Any) {
      reply = { err: { node: e instanceof NodeError, reason: e.reason ?? null, status: e.status ?? null, message: e.message } };
    }
    send(reply);
  }
}

async function side(s: Scenario, run: "bun" | "rust") {
  resetProviderHoldStore();
  for (const c of s.cards) {
    emptyRunBlocks.delete(c.id);
    for (const m of ["m1", "m2"]) { wakeBreaker.success(m); hangBreaker.success(m); }
  }
  const w = world(s);
  let op: (name: string, args: Any[]) => Promise<Any>;
  if (run === "bun") op = bunLane(w);
  else {
    await rust(w, "reset", []);
    op = (name, args) => rust(w, name, args);
  }
  const results: Any[] = [];
  for (const [name, ...args] of s.ops) {
    results.push(clone((await op(name, args)) ?? null));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  }
  return { results, trace: w.trace, state: w.state() };
}

// ── the scenarios ────────────────────────────────────────────────────────────

const card = (id: string, extra: Any = {}) => ({ id, projectId: "p", status: "in_progress", text: `Card ${id}`, description: "D", machineId: "m1", requires: [], dispatchState: "starting", deliveryCommit: null, ...extra });
const report = (extra: Any) => ({ status: "in_progress", dispatchState: "working", dispatchError: null, comments: [], deliveryBranch: null, deliveryCommit: null, baseSha: "b".repeat(40), stat: null, ...extra });
const remote = (id: string, extra: Any = {}) => ({ runId: 1, sessionKey: "node:m1:r1", node: { machineId: "m1", baseUrl: "http://node.invalid", token: "tok", runId: "r1", fails: 0, seen: [], primed: true, ...extra } });
const comment = (id: string, content: string, extra: Any = {}) => ({ id, author: "agent:a1", content, kind: "comment", createdAt: "2026-01-15T11:00:00.000Z", ...extra });
const settings = { effort: "high", model: "m-default", timeoutMin: 20 };
const fail = (reason: string, status: number | null = 400, message = `boom ${reason}`) => [{ throws: { reason, status, message } }];
const delivery = report({ status: "review", deliveryBranch: "task/x", deliveryCommit: "d".repeat(40), stat: { filesChanged: 1, insertions: 2, deletions: 0 }, comments: [comment("n1", "done", { kind: "delivery" })] });
const polls = (n: number): Array<[string]> => Array.from({ length: n }, () => ["poll"]);

const scenarios: Record<string, Scenario> = {};
const add = (name: string, s: Scenario) => { scenarios[name] = s; };
const launch = (name: string, id: string, answers: Any, extra: Any = {}, more: Partial<Scenario> = {}, times = 1) =>
  add(name, { cards: [card(id, extra)], answers, ...more, ops: Array.from({ length: times }, () => ["launch", id, settings] as [string, ...Any[]]) });

launch("launch happy", "l1", {}, { bar: "bun test" }, { runs: { l1: { runId: "old" } } });
launch("local card", "l2", {}, { machineId: "here" });
launch("no client", "l3", {}, { overflowedAt: "2026-01-15T10:00:00.000Z" }, { absent: ["client"] });
launch("no token", "l4", { token_of: [null] });
launch("no origin", "l5", { origin_url_of: [null] });
launch("no identity", "l6", { git_identity_of: [null] });
launch("identity in body", "l7", { skips_git_identity: [true], project_paused: [true] });
launch("pace hold leaves", "l8", { cloud_pace_hold: ["too fast"] }, {}, {}, 1);
launch("hook veto", "l9", { run_node_hook: [{ ok: false, reason: "asleep" }] }, {}, {}, 3);
launch("hook throws", "l10", { run_node_hook: [{ throws: "no runner" }] });
for (const reason of ["no_such_repo", "payload_too_large", "paused", "blocked_copy", "model_rejected", "cloud_wait", "cloud_quota", "cloud_repo", "cloud_account", "rejected", "unreachable"]) {
  launch(`create ${reason}`, `e_${reason}`, { create_run: fail(reason) });
  launch(`create ${reason}, overflowed`, `eo_${reason}`, { create_run: fail(reason) }, { overflowedAt: "2026-01-15T10:00:00.000Z", overflowSkipMachines: ["m2"] });
}
launch("sole machine twice", "l11", { create_run: fail("model_rejected"), machine_fits_elsewhere: [false] }, { requires: ["os:linux"] }, {}, 2);
launch("cloud setup three times", "l12", { create_run: fail("cloud_setup") }, {}, {}, 3);
launch("bundle", "l13", { create_run: [...fail("branch_unreachable"), { runId: "r2" }] }, { deliveryBranch: "task/x" });
launch("bundle without branch here", "l14", { create_run: fail("branch_unreachable"), bundle_branch: [null] }, { deliveryBranch: "task/x" });
launch("push fails", "l15", { ensure_branch_on_origin: [{ ok: false, reason: "rejected by remote" }] }, { priorBranch: "task/old" });
launch("guard twice", "l16", { ensure_branch_on_origin: [{ ok: false, reason: "guard", guard: "name in commit" }] }, { deliveryBranch: "task/x" }, {}, 2);
launch("phantom branch", "l17", { ensure_branch_on_origin: [{ ok: false, reason: "il ramo non c'è né qui né su origin" }, { ok: true }] }, { deliveryBranch: "task/gone", priorBranch: "task/old" });
const policy = { id: "cap", machineId: "m1", initiatorPersonId: "person", initiatorDeviceId: "device", model: "m-policy" };
launch("delegated", "l18", { delegated_policy_for_task: [policy] }, { delegatedStartCapabilityId: "cap" });
launch("delegated invalid", "l19", {}, { delegatedStartCapabilityId: "cap" });
launch("delegated binding fails, cancel too", "l20", { delegated_policy_for_task: [policy], record_delegated_phase: [1, "no"], cancel_run: fail("unreachable", null) }, { delegatedStartCapabilityId: "cap" });
launch("delegated binding fails", "l21", { delegated_policy_for_task: [policy], record_delegated_phase: [1, "no"] }, { delegatedStartCapabilityId: "cap" });
launch("write refused", "l22", { set_node_run: [{ throws: "read only" }] });
launch("superseded", "l23", { owns_run: [true, false] });

const polled = (name: string, id: string, answers: Any, ops: number, extra: Any = {}, more: Partial<Scenario> = {}, node: Any = {}) =>
  add(name, { cards: [card(id, { dispatchState: "working", ...extra })], slots: { [id]: remote(id, node) }, runs: { [id]: { runId: "r1", open: true } }, answers, ...more, ops: polls(ops) });

polled("mirror comments and media", "p1", {
  read_run: [report({ comments: [comment("n0", "mirrored")] }), report({ usage: { tokens: 10, cacheReadTokens: 1, costCents: 2 }, requires: ["os:linux"], comments: [comment("n0", "mirrored"), comment("n1", "with image", { media: ["/n/a.png", "/n/b.png"] }), comment("n2", "svc", { author: "agent:bad id", kind: "status" })] })],
  fetch_media: [null, [1]],
}, 2, {}, {}, { primed: false });
polled("media retries then gives up", "p2", { read_run: [report({ comments: [comment("n1", "img", { media: ["/n/a.png"] })] })], fetch_media: fail("unreachable", null) }, 4);
polled("silent node", "p3", { read_run: fail("unreachable", null) }, 3);
polled("account error", "p4", { read_run: fail("cloud_account", 403) }, 3);
polled("card done", "p5", {}, 1, { status: "done" });
polled("card back to todo", "p6", {}, 1, { status: "todo" });
polled("card moved", "p7", {}, 1, { machineId: "m2" });
polled("declared wait", "p8", { read_run: [report({ status: "todo", dispatchState: "waiting", comments: [comment("n1", "  In attesa: the CI ")] })] }, 1);
polled("declared wait, node unfit", "p9", { read_run: [report({ status: "todo", dispatchState: "waiting", comments: [comment("n1", "In attesa: serve il Mac")] })] }, 1);
polled("cloud declared wait keeps the branch", "p31", { read_run: [report({ status: "todo", dispatchState: "waiting", reason: "the CI", waitMinutes: 40, deliveryBranch: "claude/card-x" })] }, 1, {}, {}, { baseUrl: "claude-cloud://" });
polled("node parked", "p10", { read_run: [report({ status: "backlog", dispatchState: "failed", reason: "no road" })] }, 1);
polled("node has no model", "p11", { read_run: [report({ status: "backlog", dispatchState: "blocked", dispatchError: "model not available" })] }, 1);
polled("stalled", "p12", { read_run: [report({})] }, 1, { inProgressAt: "2026-01-14T00:00:00.000Z" }, {}, { stall: { fingerprint: "in_progress|working|0|||", since: NOW - 3_600_000, moved: false } });
polled("stolen", "p13", { read_run: [report({ status: "todo", dispatchState: "queued" })], seat_elsewhere: [true] }, 1, { overflowedAt: "2026-01-15T10:00:00.000Z", inProgressAt: "2026-01-15T11:00:00.000Z" });
polled("weekly limit", "p14", { read_run: [report({ status: "review", reason: "You've hit your weekly limit · resets Jan 20 at 4pm", account: "a@example.invalid" })] }, 1, { overflowedAt: "2026-01-15T10:00:00.000Z" });
polled("review, delivery lands", "p15", { read_run: [delivery] }, 1);
polled("review, red measure", "p16", { read_run: [delivery], measure_delivery_red: ["tests red\nmore"] }, 1);
polled("review, busy measure", "p17", { read_run: [delivery], measure_delivery_red: [false] }, 1);
polled("review, publish refused", "p18", { read_run: [delivery], publish_delivery: ["no push"] }, 1);
polled("review, work ref missing", "p19", { read_run: [delivery], work_ref_before_review: ["add Req:"] }, 1);
polled("review, plant fails", "p20", { read_run: [delivery], plant_branch: [{ planted: false, commit: null, commitCount: 0, reason: "bad bundle" }] }, 1);
polled("review, no publish check", "p21", { read_run: [delivery] }, 1, {}, { absent: ["publish_delivery", "measure_delivery_red", "measure_delivery"] });
polled("review on error", "p22", { read_run: [report({ status: "review", dispatchError: "quota", deliveryBranch: "task/x" })] }, 1);
polled("empty review, overflowed", "p23", { read_run: [report({ status: "review" })], fetch_bundle: [null] }, 3, { overflowedAt: "2026-01-15T10:00:00.000Z" });
polled("empty review, by hand", "p24", { read_run: [report({ status: "review" })] }, 3);
polled("empty review, already landed", "p25", { read_run: [report({ status: "review" })], delivery_landed: [true] }, 3, { deliveryCommit: "e".repeat(40) });
polled("previous mirror", "p26", { read_run: [delivery] }, 1, {}, { comments: { p26: [comment("x", "old", { messageId: "n1" })] } }, { primed: false });
polled("previous mirror will not go", "p27", { read_run: [delivery], cancel_run: fail("unreachable", null) }, 5, {}, { comments: { p27: [comment("x", "old", { messageId: "n1" })] } }, { primed: false });
polled("late comment", "p28", {}, 1, {}, { comments: { p28: [{ author: "user", content: "also this", kind: "comment", createdAt: "2026-01-15T11:30:00.000Z" }] } }, { briefedAt: "2026-01-15T11:00:00.000Z" });
add("closed mirrors", { cards: [card("p29", { status: "done" }), card("p30", { status: "done" })], answers: { retired_node_runs: [[{ taskId: "p29", machineId: "m1", runId: "a" }, { taskId: "p30", machineId: "m1", runId: "b" }, { taskId: "gone", machineId: null, runId: "c" }]], cancel_run: [...fail("conflict", 409), null] }, runs: { p30: { runId: "b" } }, ops: polls(2) });
add("bury", { cards: [card("b1")], slots: { b1: remote("b1", { fails: 30 }) }, ops: [["sweep", "b1"], ["bury", "b1"]] });
add("bury a closed card", { cards: [card("b2", { status: "review" })], slots: { b2: remote("b2") }, ops: [["sweep", "b2"], ["bury", "b2"]] });
add("park and census", { cards: [card("k1"), card("k2")], slots: { k1: remote("k1"), k2: { runId: 2, sessionKey: "node:m1:pending" } }, runs: { k2: { runId: "prev" } }, ops: [["runs_on", "m1"], ["launches"], ["park", "k1", "switch"], ["park", "k2", "switch"], ["park", "k3", "switch"], ["measuring"]] });
add("cancel", { cards: [card("k4")], slots: { k4: remote("k4", { delegation: { capabilityId: "cap" } }) }, answers: { cancel_run: [...fail("unreachable", null), null] }, ops: [["cancel", "k4"], ["cancel", "k4"], ["cancel", "nobody"]] });
add("retire previous", { cards: [card("k5"), card("k6")], runs: { k5: { runId: "a" } }, answers: { cancel_run: fail("unreachable", null) }, ops: [["retire_previous", "k5"], ["retire_previous", "k6"]] });

const restart = (name: string, id: string, extra: Any, more: Partial<Scenario> = {}) => add(name, { cards: [card(id, { dispatchState: "working", ...extra })], ...more, ops: [["after_restart", id]] });
const open = (id: string) => ({ runs: { [id]: { runId: "r1", open: true } } });
restart("restart reattaches", "r1", {}, { ...open("r1"), answers: { read_run: [report({ comments: [comment("m", "Card specchiata da x", { kind: "service" })] })] } });
restart("restart, run closed", "r2", {}, { ...open("r2"), answers: { read_run: [report({ status: "done" })] } });
restart("restart, node silent", "r3", {}, { ...open("r3"), answers: { read_run: fail("unreachable", null) } });
restart("restart, run gone", "r4", {}, { ...open("r4"), answers: { read_run: fail("not_found", 404) } });
restart("restart, cut at start", "r5", { dispatchState: "starting" });
restart("restart, by hand", "r6", {});
restart("restart, stranded red", "r7", { dispatchState: "delivered", checksState: "fail", updatedAt: "2026-01-15 10:00:00" });
restart("restart, stranded green", "r8", { dispatchState: "delivered", updatedAt: "2026-01-15 10:00:00" });
restart("restart, stranded with nothing recorded", "r12", { dispatchState: "delivered", updatedAt: "2026-01-15 10:00:00", priorBranch: "task/old", pastDeliveryBranches: ["task/old", "task/later"] });
restart("restart, cut during measure", "r9", { deliveryCommit: "f".repeat(40) });
restart("restart, landed not concluded", "r10", { deliveryCommit: "f".repeat(40), deliveryBranch: "task/x" }, { runs: { r10: { runId: "r1", open: false } } });
restart("restart, local card", "r11", { machineId: "here" });

const said = (id: string, content: string, author = "system") => ({ comments: { [id]: [{ author, content, kind: "service", createdAt: "2026-01-15T11:00:00.000Z" }] } });
launch("guard, second refusal", "s1", { ensure_branch_on_origin: [{ ok: false, reason: "guard", guard: "name" }] }, { deliveryBranch: "task/x" }, said("s1", "Push rifiutato dal push-guard, ramo «task/x»: again"));
launch("sole machine, second stall", "s2", { create_run: fail("model_rejected"), machine_fits_elsewhere: [false] }, {}, said("s2", "Unica macchina idonea: first"));
polled("red checks exhausted", "s3", { read_run: [delivery], work_ref_before_review: ["add Req:"] }, 1, {}, { comments: { s3: [1, 2, 3].map((n) => ({ author: "system", content: nodePreReviewRedMessage(n, "red"), kind: "comment", createdAt: "2026-01-15T11:00:00.000Z" })) } });
polled("no branch, requeues spent", "s4", { read_run: [report({ status: "review", reason: "nothing" })] }, 1, {}, { comments: { s4: [1, 2, 3].map(() => ({ author: "system", content: "Ramo non consegnato dal nodo «x»", kind: "comment", createdAt: "2026-01-15T11:00:00.000Z" })) } });
add("same block twice", { cards: [card("s5", { dispatchState: "working" }), card("s6")], slots: { s5: remote("s5") }, runs: { s5: { runId: "r1", open: true } }, comments: { s5: [comment("c", "I cannot run sqlite here")] }, answers: { read_run: [report({ status: "review", comments: [] })] }, ops: polls(3) });
restart("restart, delegation revoked", "s7", { delegatedStartCapabilityId: "cap" }, open("s7"));
polled("delegation revoked while running", "s8", {}, 1, { delegatedStartCapabilityId: "cap" });
polled("late comment on a parked card", "s9", {}, 1, { dispatchState: "stopped" }, { comments: { s9: [{ author: "user", content: "more", kind: "comment", createdAt: "2026-01-15T11:30:00.000Z" }] } }, { briefedAt: "2026-01-15T11:00:00.000Z" });

// A cloud delivery of a card that asks for pictures (`sendBackForPictures`).
const pictures = (name: string, id: string, more: Partial<Scenario> = {}, extra: Any = {}, answers: Any = {}) =>
  polled(name, id, { read_run: [delivery], ...answers }, 1, { description: "Allega le immagini di confronto.", ...extra }, more, { baseUrl: "claude-cloud://" });
const sentBack = (id: string) => ({ comments: { [id]: [{ author: "system", content: `${NO_PICTURES_NOTE}.`, kind: "comment", createdAt: "2026-01-15T11:00:00.000Z" }] } });
pictures("cloud, no pictures", "c1");
pictures("cloud, pictures came back", "c2", { comments: { c2: [{ author: "system", content: "pics", kind: "service", messageId: "p", media: ["/m/before.png"], createdAt: "2026-01-15T11:00:00.000Z" }] } });
pictures("cloud, no pictures twice", "c3", sentBack("c3"), { overflowSkipMachines: ["m2"] });
pictures("cloud, no pictures twice, nowhere to go", "c4", sentBack("c4"), {}, { picture_machine_exists: [false] });
pictures("cloud, no pictures asked", "c5", {}, { description: "Rename" });

for (const [name, scenario] of Object.entries(scenarios)) {
  test(name, async () => {
    const bun = await side(scenario, "bun");
    expect(await side(scenario, "rust")).toEqual(bun);
  });
}
