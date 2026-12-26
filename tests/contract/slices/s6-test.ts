/**
 * S6, the test surface (`e2eRouter`, `server/routes/e2e.ts`): 38 routes that
 * exist only where `TOPICS_E2E=1`, which the contract server always sets.
 *
 * Every route has the answer a spec gets and, where the route has one, the
 * refusal. Where a route writes, a public route reads it back. A read back is cut
 * to the fields the write touches (`only`): the rest of a card or of a session
 * belongs to other slices.
 *
 * A route with no refusal in its code has only answers it accepts: `route-fault`,
 * `checkpoint`, `terminal/park-idle`, `swap-freeze`, `mac-memory-pressure`,
 * `stale-stream-clock`, `live-work-ttl`, `sweep-ended-children`, `dispatch-hold`,
 * `native-runtime`, `reasoning-helper`, `plan-usage` and `claude-cloud`. Where an
 * input is ignored, the case sends a bad one and records what comes back.
 *
 * NOT covered here, and why:
 * - `tasks/:id/delivery` refuses only a value the database cannot bind, with the
 *   words of SQLite: not an answer a spec gets, and not one a port should copy.
 * - The closed gate (`TOPICS_E2E` unset answers 404 on all 38, and `reset` wipes
 *   every table, so a port MUST keep it). `target.ts` sets the variable for every
 *   server: covering it needs a common addition (a per-slice environment).
 * - `scheduled-cards/advance` without the scheduler hook (falls through to 404) and
 *   `claude-sessions/reap` without a reaper (501): the server always wires both.
 * - `session-usage` with `spawn`: starts a real `bun` process holding memory. Only
 *   the branches that start nothing are asked.
 * - `claude-cloud`: the sessions API is pointed at a dead loopback port and never
 *   back to the real one (`apiBase: null`), so nothing can leave the machine. The
 *   route has no refusal of its own.
 * - No HTTP read back for `route-fault` (latency only), `swap-freeze` (the views
 *   travel on the app socket only), `stale-stream-clock`, `live-work-ttl` (server
 *   timers), `subagent-phase` and `sweep-ended-children` (they need a native
 *   sub-agent, hence a model).
 *
 * The terminal cases start a `/bin/sh` through the PTY bridge, as `ws.test.ts` does.
 */
import { join } from "node:path";
import type { Target } from "../target";
import { memory, type Case } from "../cases";

type Body = any;

/** Cuts an answer down, in place, to what the case is about, before it is compared. */
const only = (pick: (body: Body) => Record<string, unknown>) => (body: Body): void => {
  const picked = pick(body);
  for (const key of Object.keys(body)) delete body[key];
  Object.assign(body, picked);
};

const fields = (row: Body, names: string[]) => (row ? Object.fromEntries(names.map((name) => [name, row[name]])) : null);

/** Like `only`, for an answer that is a bare list. */
const each = (names: string[]) => (body: Body): void => {
  body.splice(0, body.length, ...body.map((row: Body) => fields(row, names)));
};

export function cases(target: Target, _repo: string): Case[] {
  const { kept, keep, later } = memory();
  const post = (name: string, path: string, body?: unknown, extra: Partial<Case> = {}): Case =>
    ({ name, method: "POST", path, body, match: "value", ...extra });
  const get = (name: string, path: string, pick?: (body: Body) => Record<string, unknown>): Case =>
    ({ name, method: "GET", path, match: "value", ...(pick ? { keep: only(pick) } : {}) });

  // Cards: one per group of verbs, so that a state left by one verb does not reach another.
  const card = (id: string): Case =>
    post(`create the card ${id}`, "/api/boards/contract/tasks", { text: `Contract card ${id}`, description: "Described." }, {
      match: "keys",
      keep: keep(id, (b) => (b.task ?? b).id),
    });
  const taskPost = (name: string, id: string, verb: string, body: () => unknown, extra: { match?: Case["match"]; keep?: Case["keep"] } = {}): Case =>
    later({ name, method: "POST", path: () => `/api/test/tasks/${kept[id]}/${verb}`, body, match: "value", ...extra });
  /** The card as the board reads it, cut to the named fields. */
  const readCard = (name: string, id: string, names: string[]): Case =>
    later({ name, method: "GET", path: () => `/api/all-boards/tasks/${kept[id]}`, match: "value", keep: only((b) => ({ task: fields(b.task ?? b, names) })) });
  const answered = (names: string[]) => only((b) => ({ ok: b.ok, task: fields(b.task, names) }));
  const unknownCard = "00000000-0000-4000-8000-000000000000";

  const brakes = (name: string): Case =>
    get(name, "/api/dispatch/brakes", (b) => ({ brakes: b.brakes, claudeFiveHour: b.claudeFiveHour }));
  const ptyHealth = (name: string): Case =>
    get(name, "/api/system/health", (b) => ({ ptyBridge: fields(b.subsystems.find((s: Body) => s.id === "pty-bridge"), ["state", "reason", "params"]) }));
  const topicMessages = (name: string): Case =>
    later({
      name, method: "GET", path: () => `/api/topics/${kept.topic}/messages`, match: "value",
      keep: only((b) => ({
        messages: (b.messages ?? b).map((m: Body) => ({
          role: m.role,
          content: m.content,
          partial: m.partial ?? null,
          blocks: (m.blocks ?? []).map((block: Body) => block.type ?? block.kind),
          tools: (m.toolCalls ?? m.tool_calls ?? []).length,
        })),
      })),
    });
  /** The registry row of the shell staged below, as the Processes panel reads it. */
  const shell = (name: string, read: "output" | "end"): Case =>
    later({
      name, method: "GET", path: () => `/api/scripts/shell:${kept.session}:shell-1/${read}`, match: "value",
      ...(read === "output" ? { keep: only((b) => ({ output: b.output, status: b.status, exitCode: b.exitCode ?? null })) } : {}),
    });
  const terminal = (id: string): Case =>
    post(`open a shell, ${id}`, "/api/terminal/sessions", { cwd: target.home, cols: 80, rows: 24 }, {
      match: "keys",
      keep: keep(id, (b) => b.id ?? b.session.id),
    });
  const nodes = (name: string): Case =>
    get(name, "/api/machines", (b) => ({
      machines: (b.machines ?? b)
        .map((m: Body) => fields(m, ["name", "baseUrl", "status"]))
        // The machine the server runs on is listed too, under its hostname: left out.
        .filter((m: Body) => m.baseUrl !== null)
        .sort((x: Body, y: Body) => String(x.name).localeCompare(String(y.name))),
    }));

  return [
    // The hermetic boundary first: `reset` puts the whole database back.
    post("reset before any checkpoint", "/api/test/reset"),
    post("a topic the checkpoint holds", "/api/topics", { name: "Contract kept" }, { match: "keys", keep: keep("topic", (b) => b.id) }),
    post("checkpoint the database", "/api/test/checkpoint", undefined, { match: "shape" }),
    post("a topic written after the checkpoint", "/api/topics", { name: "Contract dropped" }, { match: "keys" }),
    post("reset to the checkpoint", "/api/test/reset", undefined, { match: "shape" }),
    get("topics after the reset", "/api/topics", (b) => ({ topics: Object.values<Body>(b.topics).map((t) => t.name) })),
    later({ name: "session of the kept topic", method: "GET", path: () => `/api/topics/${kept.topic}`, match: "keys", keep: keep("session", (b) => b.topic.sessionKey) }),

    // Armed first of all: it keeps the reconcile away from the cards staged further down.
    post("hold the dispatch reconcile", "/api/test/dispatch-hold", { ms: 600_000 }),
    // No card staged below may start an agent.
    { name: "board without auto dispatch", method: "PATCH", path: "/api/boards/contract/settings", body: { autoDispatch: false, maxAgents: 1 }, match: "keys" },

    post("aim the bridge health at a missing socket", "/api/test/system/pty-bridge", { socketPath: join(target.home, "no-bridge.sock") }),
    ptyHealth("health with the bridge aimed away"),
    post("a socket path that is not a string", "/api/test/system/pty-bridge", { socketPath: 7 }),

    post("arm a route fault", "/api/test/route-fault", { delayMs: 5, pathPrefix: "/api/unread" }),
    post("disarm the route fault", "/api/test/route-fault", {}),

    terminal("parked"),
    // Given back with a bridge running: before the first shell there is none to report.
    post("give the bridge health back", "/api/test/system/pty-bridge", { socketPath: null }),
    get("health with the bridge given back", "/api/system/health", (b) => ({ ptyBridge: fields(b.subsystems.find((s: Body) => s.id === "pty-bridge"), ["state"]) })),
    post("park sweep with a shell open", "/api/test/terminal/park-idle", { thresholdMs: 0 }),
    post("park sweep with no body", "/api/test/terminal/park-idle"),
    later({ name: "park a shell that left with a code", method: "POST", path: () => `/api/test/terminal/${kept.parked}/park`, body: () => ({ exitCode: 3 }), match: "value" }),
    later({ name: "park it a second time", method: "POST", path: () => `/api/test/terminal/${kept.parked}/park`, match: "value" }),
    { name: "dormant sessions after the park", method: "GET", path: "/api/terminal/sessions/dormant", match: "value", keep: each(["id", "type", "cwd"]) },
    terminal("orphaned"),
    later({ name: "orphan a shell", method: "POST", path: () => `/api/test/terminal/${kept.orphaned}/orphan`, match: "value" }),
    post("orphan a session that is not there", "/api/test/terminal/nothing-here/orphan"),
    { name: "roster after the orphan", method: "GET", path: "/api/terminal/sessions", match: "value", keep: each(["id", "type"]) },

    post("an organisation", "/api/auth/orgs", { name: "Contract org" }, { match: "keys", keep: keep("org", (b) => (b.org ?? b).id) }),
    later({ name: "a second person in the organisation", method: "POST", path: () => `/api/test/orgs/${kept.org}/members`, body: () => ({ name: "Second Person" }), match: "value" }),
    post("a member without a name", "/api/test/orgs/nothing-here/members", {}),
    post("a member of an organisation that is not there", "/api/test/orgs/nothing-here/members", { name: "Second Person" }),
    later({
      name: "members of the organisation", method: "GET", path: () => `/api/auth/orgs/${kept.org}/members`, match: "value",
      keep: only((b) => ({ members: (b.members ?? b).map((m: Body) => fields(m, ["name", "displayName", "role"])) })),
    }),

    later({ name: "a background shell starts", method: "POST", path: () => "/api/test/background-shell", body: () => ({ sessionKey: kept.session, topicId: kept.topic, shellId: "shell-1", command: "sleep 1000", cwd: target.home }), match: "value" }),
    shell("output of the running shell", "output"),
    later({ name: "the background shell ends", method: "POST", path: () => "/api/test/background-shell", body: () => ({ sessionKey: kept.session, shellId: "shell-1", output: "done\n", status: "completed", exitCode: 0 }), match: "value" }),
    shell("output of the ended shell", "output"),
    shell("how the shell ended", "end"),
    post("a background shell without its ids", "/api/test/background-shell", {}),

    card("bound"),
    later({ name: "bind a card to a session", method: "POST", path: () => "/api/test/card-session", body: () => ({ taskId: kept.bound, topicId: kept.topic, model: "contract-model" }), match: "value" }),
    post("a card session without its ids", "/api/test/card-session", {}),
    readCard("card bound to a session", "bound", ["assignedTopicId", "model"]),

    later({ name: "tokens of a session", method: "POST", path: () => "/api/test/session-usage", body: () => ({ sessionKey: kept.session, model: "contract-model", input: 100, output: 20, cacheRead: 5 }), match: "value" }),
    later({ name: "stop a session with no process", method: "POST", path: () => "/api/test/session-usage", body: () => ({ sessionKey: kept.session, stop: true }), match: "value" }),
    post("usage without a session", "/api/test/session-usage", {}),
    get("usage of the session", "/api/usage/sessions", (b) => ({
      sessions: b.sessions.filter((s: Body) => s.sessionKey === kept.session),
    })),

    post("freeze one tree", "/api/test/swap-freeze", { views: [{ sessionKey: "topic:contract", pids: [1], since: 0 }] }),
    post("thaw every tree", "/api/test/swap-freeze", { views: [] }),
    post("a freeze that is not a list", "/api/test/swap-freeze", "{not json"),

    post("a Mac out of memory", "/api/test/mac-memory-pressure", {
      reading: { swapUsedMB: 30_000, swapTotalMB: 32_000, swapGrowthMB: 4_000, compressorPages: 900_000, pageSize: 16_384, totalRamBytes: 17_179_869_184, pressureLevel: 2, availMB: 200 },
    }),
    post("a Mac with nothing read", "/api/test/mac-memory-pressure", { reading: {} }),
    post("clear the memory reading", "/api/test/mac-memory-pressure", { reading: null }),

    post("one reaper pass", "/api/test/claude-sessions/reap", { aheadMs: 7_200_000 }),
    post("one reaper pass with no body", "/api/test/claude-sessions/reap"),

    post("cut the stale stream clock", "/api/test/stale-stream-clock", { timeoutMs: 600_000, tickMs: 60_000 }),
    post("stale stream clock below the floor", "/api/test/stale-stream-clock", { timeoutMs: -1, tickMs: 1 }),
    post("cut the ended row lifetime", "/api/test/live-work-ttl", { ttlMs: 1000 }),
    post("give the ended row lifetime back", "/api/test/live-work-ttl", {}),

    post("set the phase of a child", "/api/test/subagent-phase", { id: "contract-child", phase: "waiting-results" }),
    post("a phase nobody knows", "/api/test/subagent-phase", { id: "contract-child", phase: "sleeping" }),
    post("sweep the ended children", "/api/test/sweep-ended-children", { aheadMs: 90_000_000 }),
    post("sweep the ended children with no body", "/api/test/sweep-ended-children"),

    post("register the native runtime", "/api/test/native-runtime", { on: true, workspace: target.home }),
    get("providers with the native runtime", "/api/providers", (b) => ({ topics: (b.providers ?? b).filter((p: Body) => (p.name ?? p.id) === "topics").length })),
    post("remove the native runtime", "/api/test/native-runtime", { on: false }),
    get("providers without the native runtime", "/api/providers", (b) => ({ topics: (b.providers ?? b).filter((p: Body) => (p.name ?? p.id) === "topics").length })),

    post("a fake reasoning helper", "/api/test/reasoning-helper", { path: join(target.home, "no-helper") }),
    post("a translation with the missing helper", "/api/reasoning/translate", { text: "The answer is here." }),
    post("give the reasoning helper back", "/api/test/reasoning-helper", { path: null }),

    post("a spent plan window", "/api/test/plan-usage", { fiveHour: { utilization: 100, resetsAtMs: 4_102_444_800_000 }, sevenDay: null }),
    brakes("brakes with a spent window"),
    post("clear the plan window", "/api/test/plan-usage", { clear: true }),
    brakes("brakes with the window cleared"),

    post("a hold without an end", "/api/test/provider-hold", { provider: "codex" }),
    post("hold codex", "/api/test/provider-hold", { provider: "codex", untilMs: 4_102_444_800_000, window: "seven_day" }),
    brakes("brakes with codex held"),
    post("release codex", "/api/test/provider-hold", { provider: "codex", clear: true }),
    brakes("brakes with codex released"),

    later({ name: "write a row with blocks", method: "POST", path: () => `/api/test/topics/${kept.topic}/session-row`, body: () => ({ role: "assistant", content: "Staged row.", blocks: [{ type: "text", text: "Staged row." }] }), match: "shape" }),
    post("a row for a topic that is not there", `/api/test/topics/${unknownCard}/session-row`, { content: "x" }),
    topicMessages("messages with the staged row"),
    later({ name: "a turn in flight", method: "POST", path: () => "/api/test/streams/partial", body: () => ({ sessionKey: kept.session, finishedTools: 2, toolKb: 1 }), match: "value",
      // The id of the staged message carries the session's hex: not one the normalizer knows.
      keep: (b) => { b.messageId = b.messageId?.replace(/^topic[0-9a-f]{8}/, "topic<id>"); },
    }),
    post("a turn in flight without a session", "/api/test/streams/partial", {}),
    topicMessages("messages with the turn in flight"),

    card("anchored"),
    taskPost("an anchored comment", "anchored", "anchored-comment", () => ({ content: "Anchored words.", messageId: "contract-message" }), {
      keep: only((b) => ({ ok: b.ok, comment: fields(b.comment, ["author", "content", "kind", "messageId"]) })),
    }),
    taskPost("an anchored comment without its message", "anchored", "anchored-comment", () => ({ content: "Anchored words." })),
    later({
      name: "thread with the anchored comment", method: "GET", path: () => `/api/boards/contract/tasks/${kept.anchored}`, match: "value",
      keep: only((b) => ({ comments: b.comments.map((c: Body) => fields(c, ["author", "content", "kind", "messageId"])) })),
    }),

    card("working"),
    taskPost("bind a card to a topic as working", "working", "bind-topic", () => ({ topicId: kept.topic, dispatchState: "working" }), { keep: answered(["assignedTopicId", "dispatchState"]) }),
    taskPost("bind without a topic", "working", "bind-topic", () => ({})),
    readCard("card bound as working", "working", ["assignedTopicId", "dispatchState"]),
    taskPost("set the dispatch chip", "working", "dispatch-state", () => ({ state: "failed", error: "Contract failure" }), { keep: answered(["dispatchState", "dispatchError"]) }),
    post("dispatch chip of a card that is not there", `/api/test/tasks/${unknownCard}/dispatch-state`, { state: "working" }),
    readCard("card with the dispatch chip", "working", ["dispatchState", "dispatchError"]),

    card("gated"),
    // Today's Bun: 3 attempts written, 2 read back, because the declared wait gives one back.
    taskPost("hold a card at the gate", "gated", "dispatch-gate", () => ({ attempts: 3, deferMinutes: 60, deferReason: "Contract wait" }), { keep: answered(["dispatchAttempts", "dispatchState", "waitReason"]) }),
    post("gate of a card that is not there", `/api/test/tasks/${unknownCard}/dispatch-gate`, {}),
    readCard("card held at the gate", "gated", ["dispatchAttempts", "dispatchState", "waitReason", "status"]),

    // The scheduler clock, proved on a sleeping card: a tick past its wake time sends it back to Todo.
    // (A schedule of the board cannot be switched on from here: it asks the person's signature.)
    card("asleep"),
    later({ name: "put a card to sleep", method: "PATCH", path: () => `/api/boards/contract/tasks/${kept.asleep}`, body: () => ({ wakeAt: "2030-03-04T09:00:00.000Z" }), match: "keys" }),
    readCard("card asleep", "asleep", ["status", "wakeAt"]),
    post("advance with a date that is not one", "/api/test/scheduled-cards/advance", { now: "soon" }),
    post("advance past the wake time", "/api/test/scheduled-cards/advance", { now: "2030-03-04T09:01:00.000Z" }),
    readCard("card woken by the clock", "asleep", ["status", "wakeAt"]),
    post("give the scheduler clock back", "/api/test/scheduled-cards/advance", { now: null }),

    card("delivered"),
    // Today's Bun: `delivery` of an unknown card answers 200 and writes nothing, where `dispatch-state` answers 400.
    taskPost("a delivery", "delivered", "delivery", () => ({ branch: "contract/branch", commit: "0000000000000000000000000000000000000001", filesChanged: 2, insertions: 10, deletions: 1 })),
    post("delivery of a card that is not there", `/api/test/tasks/${unknownCard}/delivery`, {}),
    readCard("card with a delivery", "delivered", ["deliveryBranch", "deliveryCommit", "deliveryFilesChanged", "deliveryInsertions", "deliveryDeletions"]),
    taskPost("a landing verdict", "delivered", "landing", () => ({ branch: "contract/branch", commit: "0000000000000000000000000000000000000002", state: "unlanded" }), { keep: answered(["deliveryCommit", "landingState", "deliveryFilesChanged"]) }),
    taskPost("a landing verdict nobody knows", "delivered", "landing", () => ({ state: "lost" })),
    readCard("card with a landing verdict", "delivered", ["deliveryCommit", "landingState", "deliveryFilesChanged"]),

    card("reviewed"),
    taskPost("when the card entered review", "reviewed", "review-at", () => ({ at: "2026-01-02T03:04:05.000Z" })),
    taskPost("a review time that is not a date", "reviewed", "review-at", () => ({ at: "yesterday" })),
    readCard("card with its review time", "reviewed", ["reviewAt"]),
    taskPost("checks that failed", "reviewed", "checks", () => ({ state: "fail" }), { keep: answered(["checksState"]) }),
    taskPost("a check state nobody knows", "reviewed", "checks", () => ({ state: "maybe" })),
    readCard("card with failed checks", "reviewed", ["checksState"]),

    card("system"),
    taskPost("delivered by the system", "system", "system-delivery", () => ({ cause: "model_refused", reason: "Contract refusal" }), { keep: answered(["status", "deliveredBy"]) }),
    taskPost("a cause nobody knows", "system", "system-delivery", () => ({ cause: "boredom" })),
    readCard("card delivered by the system", "system", ["status", "deliveredBy"]),

    card("fanned"),
    taskPost("two attempts", "fanned", "attempts", () => ({
      attempts: [
        { model: "contract-model", state: "delivered", filesChanged: 1, insertions: 2, deletions: 0, summary: "First" },
        { model: "contract-model", state: "failed", error: "Second failed" },
      ],
    }), { match: "shape" }),
    taskPost("no attempts", "fanned", "attempts", () => ({ attempts: [] })),
    later({
      name: "attempts of the card", method: "GET", path: () => `/api/boards/contract/tasks/${kept.fanned}/attempts`, match: "value",
      keep: only((b) => ({ attempts: (b.attempts ?? b).map((a: Body) => fields(a, ["idx", "model", "state", "summary", "error", "filesChanged"])) })),
    }),

    post("pair a node", "/api/test/machines", { name: "Contract Node", baseUrl: "https://contract-node.test:3333" }, { match: "shape" }),
    post("pair a silent node", "/api/test/machines", { name: "Silent Node", status: "offline" }, { match: "shape" }),
    post("a node without a name", "/api/test/machines", {}),
    post("a node in a state nobody knows", "/api/test/machines", { name: "Contract Node", status: "asleep" }),
    nodes("nodes after the pairing"),

    post("play the Claude cloud", "/api/test/claude-cloud", { apiBase: "http://127.0.0.1:9" }, { match: "shape" }),
    nodes("nodes with the cloud"),

    post("release the dispatch reconcile", "/api/test/dispatch-hold", {}),
  ];
}
