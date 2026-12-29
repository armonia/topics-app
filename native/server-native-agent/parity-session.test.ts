/**
 * The Rust provider and detached turns against `server/providers/native`: the
 * same whole turns, through the same turn host and against the same scripted
 * model, comparing the spec line byte for byte, the requests the model got, the
 * `StreamHandler` events and what the server is told about each turn. Then the
 * journal reader, the host binary lookup and the small pure pieces.
 *
 *   cargo build --release --manifest-path native/turn-host/Cargo.toml
 *   cargo build --manifest-path native/server-native-agent/Cargo.toml --bin driver_session
 *   bun test ./native/server-native-agent/parity-session.test.ts
 *
 * Bun runs under the real AI broker daemon, on its own socket; Rust under the
 * driver's own broker. Only the fake models listen, on 127.0.0.1.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stopOwnAiBridges, testBridgeSocket } from "../../scripts/stray-ai-bridges";
import { startFakeAnthropic, installFakeAnthropic, type FakeAnthropic, type FakeRound } from "../../tests/e2e/helpers/fake-anthropic-api";
import type { StreamHandler } from "../../server/providers/types";
import { startDriver, type Outside } from "./driver-session";

const REPO = resolve(import.meta.dir, "../..");
const TURN_HOST = process.env.TOPICS_PARITY_TURN_HOST ?? join(REPO, "native/turn-host/target/release/turn-host");
const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-session-")));
const home = join(root, "home");
const dataDir = join(root, "data");
const ws = join(root, "ws");
for (const d of [home, dataDir, ws]) mkdirSync(d, { recursive: true });
writeFileSync(join(ws, "notes.txt"), "line one\nline due 😀 «virgolette»\n");

const envKeys = ["TOPICS_AI_BRIDGE_SOCKET", "TOPICS_DATA_DIR", "TOPICS_AI_BRIDGE", "HOME", "TOPICS_CREDENTIALS_KEYCHAIN", "TOPICS_NATIVE_DETACHED", "ANTHROPIC_BASE_URL", "TOPICS_TURN_HOST_BIN", "TOPICS_TURN_HOST_POOL", "TOPICS_CACHE_KEEPALIVE", "CLAUDE_EFFORT", "TOPICS_CLAUDE_EFFORT", "CLAUDE_MODEL", "CLAUDE_MAX_TOKENS"] as const;
const previousEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
for (const k of envKeys) delete process.env[k];
Object.assign(process.env, {
  TOPICS_AI_BRIDGE_SOCKET: testBridgeSocket("parity-session"),
  TOPICS_DATA_DIR: dataDir,
  TOPICS_AI_BRIDGE: "1",
  HOME: home,
  TOPICS_CREDENTIALS_KEYCHAIN: "0",
  TOPICS_TURN_HOST_BIN: TURN_HOST,
  TOPICS_TURN_HOST_POOL: "0",
  TOPICS_CACHE_KEEPALIVE: "off",
});

const { NativeProvider, nativeSystemPrompt, compactSessionNow, DEFAULT_MODEL } = await import("../../server/providers/native/provider");
const detached = await import("../../server/providers/native/detached-turn");
const binary = await import("../../server/providers/native/turn-host-binary");
const { journalReader, journalingHandler } = await import("../../server/providers/native/turn-journal");
const { configureNativeHistorySource } = await import("../../server/providers/native/history-rehydrate");
const { nativeHistorySource } = await import("../../server/providers/native/history-source");
const { topicsToolNames, topicsToolSpecs } = await import("../../server/providers/native/topics-tools");
const { hostGuards } = await import("../../server/providers/native/host-guards");
const { levelFor } = await import("../../server/providers/native/permissions");
const { sessionWorkspace, ensureIsolatedWorkspace } = await import("../../server/providers/native/production-isolation");
const { __resetAiBridgeClientForTests, getAiBridgeClient } = await import("../../server/lib/ai-bridge-client");
const { initDatabase } = await import("../../server/db");
const { languageDirective, languageReminder, resolveClaudeEffort } = await import("../../server/lib/topics-agent-prompt");
const { createDelegationTracker, delegationPolicy } = await import("../../server/lib/delegation-policy");
const { resolveClaudeModel, resolveClaudeMaxTokens } = await import("../../server/services/app-settings");
const { clampMaxTokens } = await import("../../server/lib/native-parity");
const { nativeModelId } = await import("../../shared/task-coding-models");
const { parseClaudeModelId, CLAUDE_NEWEST } = await import("../../shared/claude-model-id");
const { getTopicWorkspaceForSession } = await import("../../server/lib/agent-workspace");
const { PRODUCTION_CHECKOUT_ROOT } = await import("../../server/lib/live-checkout-branch-guard");
const orchestrator = await import("../../server/services/global-orchestrator-session");
const { issueSessionTokenFile } = await import("../../server/lib/session-token");
const { topicsHome } = await import("../../server/services/daemon-state");
const { topicsAppBaseUrl } = await import("../../server/providers/claude-code");
const { nativeSubagentToolPolicy, toolAllowedByPolicy } = await import("../../server/lib/subagent-tool-policy");
const { providerHold } = await import("../../server/lib/provider-hold");
const { takeTurnEnd } = await import("../../server/providers/turn-end-registry");
const { readNativeUsage } = await import("../../server/providers/native-usage-registry");
const { apiCallCostUsd } = await import("../../server/usage/pricing");
const { finalTextOfHistory } = await import("../../server/lib/stray-turn-answer");
const { deadStoreIsOpenRowsTurn } = await import("../../server/lib/boot-native-turns");
const { detectUserInputRequest } = await import("../../server/providers/ask-user-detector");
const { redactDeep, redactSecrets } = await import("../../server/lib/secret-redaction");
const { toolCallResultText } = await import("../../shared/lean-tool-call");

const db = initDatabase(REPO, dataDir);
const dbPath = db.filename;

// ── Threads and topics ──────────────────────────────────────────────────────

const threads: Record<string, any[]> = {
  "topic:parity-rehydrate": [
    { role: "user", content: "read the notes", id: "u1" },
    { role: "assistant", content: "Looking. Done: two lines.", id: "a1", toolCalls: [{ id: "call 1", name: "Read File", args: { path: "notes.txt" }, result: "line one", status: "done", contentOffset: 9 }] },
    { role: "user", content: "SCEN:after-restart", id: "u2" },
  ],
};
const loadThread = (sk: string) => threads[sk] ?? [];
configureNativeHistorySource((sk) => nativeHistorySource({ loadActiveThread: loadThread } as never, sk));

function topicRow(sessionKey: string, cols: Record<string, string>) {
  const names = ["id", "session_key", "name", "slug", "created_at", "updated_at", ...Object.keys(cols)];
  const now = new Date().toISOString();
  const values = [sessionKey, sessionKey, "parity", sessionKey.replace(/\W/g, "-"), now, now, ...Object.values(cols)];
  db.prepare(`INSERT INTO topics (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...values);
}

// ── The outside world of the Rust side: the same functions Bun calls ────────

const rustUsage = new Map<string, any[]>();
const rustEnds = new Map<string, any[]>();
const push = (m: Map<string, any[]>, k: string, v: unknown) => m.set(k, [...(m.get(k) ?? []), v]);
const orFalse = (f: () => boolean) => { try { return f(); } catch { return false; } };

const outside: Outside = {
  parseModel: (id) => { const p = parseClaudeModelId(id); return p ? { family: p.family, version: p.rank } : null; },
  newestTested: (f) => CLAUDE_NEWEST[f as keyof typeof CLAUDE_NEWEST] ?? null,
  baseUrl: () => topicsAppBaseUrl(),
  topicsHome: () => topicsHome(),
  toolsForProfile: (profile, cwd) => topicsToolSpecs(profile ?? undefined, { cwd }),
  toolNames: () => topicsToolNames(),
  mcpToolSpecs: () => [],
  languageDirective: () => languageDirective(),
  languageReminder: () => languageReminder(),
  delegationPolicy: () => delegationPolicy(),
  delegationState: (from) => createDelegationTracker(undefined, from ?? undefined).state(),
  resolveEffort: (topic) => resolveClaudeEffort(topic),
  resolveModel: () => resolveClaudeModel() ?? null,
  turnMaxTokens: () => clampMaxTokens(resolveClaudeMaxTokens()),
  nativeModelId: (m) => nativeModelId(m),
  topicWorkspace: (sk) => getTopicWorkspaceForSession(sk),
  sessionWorkspace: (bound, sk) => sessionWorkspace(bound, sk, PRODUCTION_CHECKOUT_ROOT),
  ensureWorkspace: () => null,
  hostGuards: () => hostGuards(),
  levelFor: (raw) => levelFor(raw),
  isGlobal: (sk) => orFalse(() => orchestrator.isGlobalOrchestratorSession(db, sk)),
  isEligible: (sk) => orFalse(() => orchestrator.isEligibleGlobalOrchestratorSession(db, sk)),
  issueToken: (dir, sk) => { issueSessionTokenFile(dir, sk); },
  compactAt: () => null,
  subagentPolicy: (sk) => { const p = nativeSubagentToolPolicy(sk); return p ? { allowed: p.allowed ? [...p.allowed] : null, noDelegation: p.noDelegation } : null; },
  toolAllowed: (p, name) => toolAllowedByPolicy({ allowed: p.allowed ? new Set(p.allowed) : null, noDelegation: p.noDelegation } as never, name),
  providerHold: () => providerHold(),
  steerClose: () => null,
  recordUsage: (sk, u, model) => { push(rustUsage, sk, [u, model]); },
  recordTurnEnd: (sk, info) => { push(rustEnds, sk, info); },
  costUsd: (model, u) => apiCallCostUsd(model, u),
  finalText: (h) => finalTextOfHistory(h),
  deliverStray: () => null,
  deadStore: (endOffset, createdAt, since) => deadStoreIsOpenRowsTurn({ endOffset, createdAt: createdAt ?? undefined }, since),
  detectAsk: (name, input) => detectUserInputRequest({ name, input }),
  loadActiveThread: (sk) => loadThread(sk),
  redactSecrets: (t) => redactSecrets(t),
  redactDeep: (v) => redactDeep(v),
  toolCallResultText: (c) => toolCallResultText(c) ?? null,
};

// ── The fake models, one per side so both see the same ids ──────────────────

const tool = (name: string, input: Record<string, unknown>) => ({ name, input });
const scripts: Record<string, FakeRound[]> = {
  plain: [{ text: "Hello «there» 😀", cache: { read: 11, creation: 7, creation1h: 3 } }],
  work: [{ thinking: "let me look", text: "Reading.", tools: [tool("read_file", { path: "notes.txt" })] }, { text: "Two lines." }],
  again: [{ text: "Still two." }],
  refused: [{ failFirst: { status: 400, times: 99, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "nope" } }) } }],
  slow: [{ textPieces: 40, pieceMs: 100 }],
  steer: [{ text: "unused" }],
  "after-restart": [{ text: "I remember." }],
  side: [{ text: "A title", cache: { read: 1, creation: 2, creation1h: 2 } }],
  "side-refused": [{ failFirst: { status: 400, times: 99 } }],
};
let bunFake: FakeAnthropic;
let rustFake: FakeAnthropic;
let undoFake: () => void;
let driver: ReturnType<typeof startDriver>;
let bun: InstanceType<typeof NativeProvider>;
const bunWrote: string[] = [];

beforeAll(async () => {
  if (!existsSync(TURN_HOST)) throw new Error(`no turn host at ${TURN_HOST}: cargo build --release --manifest-path native/turn-host/Cargo.toml`);
  bunFake = await startFakeAnthropic(scripts);
  rustFake = await startFakeAnthropic(scripts);
  undoFake = installFakeAnthropic(home, bunFake.baseUrl);
  // Each side's environment names its own model: that variable wins over settings.json.
  process.env.ANTHROPIC_BASE_URL = bunFake.baseUrl;
  driver = startDriver(outside, { ANTHROPIC_BASE_URL: rustFake.baseUrl });
  await driver.run("init", { tree: REPO, db: dbPath, defaultWorkspace: null, model: null });
  bun = new NativeProvider({ type: "native" });
  const client = getAiBridgeClient();
  const write = client.write.bind(client);
  client.write = (id: string, line: string) => { bunWrote.push(line); write(id, line); };
}, 30_000);

afterAll(async () => {
  driver?.stop();
  bun?.stop();
  __resetAiBridgeClientForTests();
  await stopOwnAiBridges();
  undoFake?.();
  await bunFake?.close();
  await rustFake?.close();
  configureNativeHistorySource(null);
  rmSync(root, { recursive: true, force: true });
  for (const k of envKeys) previousEnv[k] === undefined ? delete process.env[k] : (process.env[k] = previousEnv[k]!);
});

function recorder(events: Array<[string, unknown[]]>): StreamHandler {
  return new Proxy({}, {
    get: (_t, name: string) => (typeof name === "string" && name.startsWith("on") ? (...args: unknown[]) => { events.push([name, args]); } : undefined),
  }) as StreamHandler;
}

/** As the two sides are compared: through JSON, as the windows receive it. */
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v));
/** The two fake models differ only by port. */
const requests = (f: FakeAnthropic, from: number) => f.requests.slice(from).map((r) => {
  const headers: Record<string, string> = {};
  for (let i = 0; i < r.rawHeaders.length; i += 2) {
    const name = r.rawHeaders[i]!.toLowerCase();
    if (name !== "host" && name !== "content-length") headers[name] = r.rawHeaders[i + 1]!;
  }
  return { body: JSON.stringify(r.body), headers };
});

interface Turn { message: string; options?: Record<string, unknown> }

/** One turn on both sides; everything observable must match. */
async function turn(sk: string, { message, options = {} }: Turn) {
  const marks = { bunWrote: bunWrote.length, rustWrote: driver.wrote.length, rustEvents: driver.events.length, bun: bunFake.requests.length, rust: rustFake.requests.length, rustUsage: (rustUsage.get(sk) ?? []).length };
  const bunEvents: Array<[string, unknown[]]> = [];
  await bun.sendChat(sk, message, recorder(bunEvents), structuredClone(options) as never);
  const bunEnd = plain(takeTurnEnd(sk) ?? null);
  rustEnds.delete(sk);
  await driver.run("send", { sessionKey: sk, message, options });
  const rustEvents = driver.events.slice(marks.rustEvents);
  const bunSpecs = bunWrote.slice(marks.bunWrote);
  const rustSpecs = driver.wrote.slice(marks.rustWrote);

  // Each side names its own process as the server its guard must never let a command signal,
  // and each spawn its own delivery.
  const sameNames = (lines: string[]) => lines.map((l) => l.replace(/"serverPid":[1-9]\d*/, '"serverPid":1').replace(/"deliveryId":"[^"]+"/, '"deliveryId":"d"'));
  expect(sameNames(rustSpecs)).toEqual(sameNames(bunSpecs));
  expect(plain(rustEvents)).toEqual(plain(bunEvents));
  expect(requests(rustFake, marks.rust)).toEqual(requests(bunFake, marks.bun));
  expect(rustEnds.get(sk)?.at(-1) ?? null).toEqual(bunEnd);
  // The spend registry: what Rust reported is what Bun's holds for the session.
  const total = (k: string) => (rustUsage.get(sk) ?? []).reduce((sum, [u]) => sum + u[k], 0);
  const spent = readNativeUsage(sk);
  for (const [mine, theirs] of [["input", "inputTokens"], ["output", "outputTokens"], ["cacheRead", "cacheReadTokens"], ["cacheWrite", "cacheWriteTokens"], ["cacheWrite1h", "cacheWrite1hTokens"]] as const) expect(total(mine)).toBe(spent?.[theirs] ?? 0);
  return { events: bunEvents, spec: bunSpecs[0] ? JSON.parse(bunSpecs[0]) : null, requests: requests(bunFake, marks.bun), usage: (rustUsage.get(sk) ?? []).slice(marks.rustUsage) };
}

const names = (events: Array<[string, unknown[]]>) => events.map(([n]) => n);

describe("whole turns, both sides", () => {
  test("a chat with no project, then a second turn on the history the host gave back", async () => {
    const sk = "topic:parity-plain";
    const first = await turn(sk, { message: "SCEN:plain" });
    expect(names(first.events)).toContain("onDone");
    expect(first.spec.tools.map((t: any) => t.name)).toEqual(["todo_write", "web_fetch"]);
    expect(first.requests).toHaveLength(1);
    const second = await turn(sk, { message: "SCEN:again", options: { turnId: "row-2" } });
    expect(second.spec.history).toHaveLength(3);
  }, 40_000);

  test("a topic with a project: tools, Topics tools, effort, autonomy, a tool round", async () => {
    const sk = "topic:parity-work";
    topicRow(sk, { project_path: ws, effort: "high", autonomy_level: "yolo" });
    const first = await turn(sk, { message: "SCEN:work" });
    expect(names(first.events)).toEqual(expect.arrayContaining(["onToolStart", "onToolResult", "onThinkingDelta", "onCallUsage", "onDone"]));
    expect(first.spec.effort).toBe("high");
    expect(first.spec.autonomy).toBe("yolo");
    expect(first.spec.topics.sessionKey).toBe(sk);
    expect(first.spec.tools.length).toBeGreaterThan(20);
    expect(first.usage.length).toBe(2);
    // Thinking blocks and tool results come back in the host's key order: the next spec must keep it.
    await turn(sk, { message: "SCEN:again" });
  }, 60_000);

  test("a bridge-only topic, the caller's history, a skill's context, shared context and a system prompt", async () => {
    const sk = "topic:parity-options";
    topicRow(sk, { project_path: ws, mcp_policy: "bridge-only", autonomy_level: "ask" });
    const out = await turn(sk, {
      message: "/recap SCEN:plain",
      options: {
        history: [{ role: "user", content: "earlier" }, { role: "assistant", content: "yes" }, { role: "user", content: "unanswered" }],
        slashContext: "CONTEXT «x»", stableContext: "SHARED", systemPrompt: "BASE", model: "haiku",
      },
    });
    expect(out.spec.topics.profile).toBe("dispatch");
    expect(out.spec.history.at(-1).content.map((b: any) => b.text)).toEqual(["unanswered", "CONTEXT «x»", "/recap SCEN:plain"]);
    await turn(sk, { message: "SCEN:again", options: { slashContext: "" } });
  }, 60_000);

  test("a session rebuilt from the stored thread", async () => {
    const out = await turn("topic:parity-rehydrate", { message: "SCEN:after-restart" });
    expect(out.spec.history.length).toBeGreaterThan(3);
  }, 40_000);

  test("the API refuses: the error in the chat and the turn's end", async () => {
    const out = await turn("topic:parity-refused", { message: "SCEN:refused" });
    expect(names(out.events)).toContain("onError");
  }, 40_000);

  test("a Stop while the answer streams", async () => {
    const sk = "topic:parity-stop";
    const run = async (send: (h: StreamHandler) => Promise<unknown>, seen: () => boolean, stop: () => Promise<unknown>) => {
      const events: Array<[string, unknown[]]> = [];
      const running = send(recorder(events));
      const until = Date.now() + 15_000;
      while (!seen() && Date.now() < until) await Bun.sleep(20);
      await stop();
      await running;
      return events;
    };
    let bunSeen = 0;
    const bunEvents: Array<[string, unknown[]]> = [];
    const h = recorder(bunEvents);
    const sending = bun.sendChat(sk, "SCEN:slow", new Proxy(h, { get: (t: any, n: string) => (n === "onTextDelta" ? (...a: unknown[]) => { bunSeen++; t[n](...a); } : t[n]) }));
    while (bunSeen < 2) await Bun.sleep(20);
    await bun.abort(sk, undefined, "user");
    await sending;
    const bunEnd = plain(takeTurnEnd(sk));
    const mark = driver.events.length;
    rustEnds.delete(sk);
    await run(
      () => driver.run("send", { sessionKey: sk, message: "SCEN:slow", options: {} }),
      () => driver.events.slice(mark).filter(([n]) => n === "onTextDelta").length >= 2,
      () => driver.run("abort", { sessionKey: sk, reason: "user" }),
    );
    const rustEvents = driver.events.slice(mark);
    const tail = (e: Array<[string, unknown[]]>) => plain(e.filter(([n]) => n !== "onTextDelta")).map(([n, a]: any) => [n, n === "onAborted" ? { ...a[0], result: "" } : null]);
    expect(tail(rustEvents)).toEqual(tail(bunEvents));
    expect(names(bunEvents)).toContain("onAborted");
    expect(rustEnds.get(sk)?.at(-1)).toEqual(bunEnd);
  }, 40_000);

  test("complete(): the answer, its usage and price; a refusal throws", async () => {
    const messages = [{ role: "user", content: "SCEN:side" }];
    const a = await bun.complete(messages as never, { purpose: "title" as never });
    const b = await driver.run("complete", { messages, options: { purpose: "title" } });
    expect(b).toEqual(plain(a));
    const strip = (r: ReturnType<typeof requests>) => r.map((x) => x.body);
    expect(strip(requests(rustFake, rustFake.requests.length - 1))).toEqual(strip(requests(bunFake, bunFake.requests.length - 1)));
    const bad = [{ role: "user", content: "SCEN:side-refused" }];
    const thrown = await bun.complete(bad as never, {}).then(() => "", (e) => String(e.message));
    expect((await driver.run("complete", { messages: bad, options: {} })).throws).toBe(thrown);
    expect(thrown.length).toBeGreaterThan(0);
  }, 40_000);

  test("/compact, the epoch, the probes, the models and the diagnosis", async () => {
    for (const sk of ["topic:parity-plain", "topic:parity-never"]) {
      let compacted: unknown;
      try { compacted = plain(bun.compactNow(sk)); } catch (e) { compacted = { throws: (e as Error).message }; }
      expect(await driver.run("compactNow", { sessionKey: sk })).toEqual(compacted as never);
      expect(await driver.run("epoch", { sessionKey: sk })).toBe(bun.contextEpoch(sk));
      const probes = await driver.run("probes", { sessionKey: sk });
      expect(probes).toEqual({ owns: bun.ownsSession(sk), alive: bun.isTurnProcessAlive(sk), detached: bun.turnRunsDetached(sk), hasLive: await bun.hasLiveSession(sk), reattach: bun.reattachEnabled() });
    }
    for (const model of [null, "opus", "claude-haiku-4-5", "sonnet[1m]", "gpt-x"]) {
      expect(await driver.run("models", { model })).toEqual({ default: bun.defaultModel(), completion: bun.completionModel(model ? { model } : undefined) });
    }
    expect(await driver.run("diagnose", {})).toEqual(plain(await bun.diagnose()));
    expect(DEFAULT_MODEL).toBe(CLAUDE_NEWEST.sonnet);
  }, 40_000);

  test("a host that cannot start: the same message in the chat", async () => {
    const missing = join(root, "no-such-turn-host");
    process.env.TOPICS_TURN_HOST_BIN = missing;
    const other = startDriver(outside, { ANTHROPIC_BASE_URL: rustFake.baseUrl, TOPICS_TURN_HOST_BIN: missing });
    try {
      await other.run("init", { tree: REPO, db: dbPath });
      const events: Array<[string, unknown[]]> = [];
      await bun.sendChat("topic:parity-missing", "SCEN:plain", recorder(events));
      await other.run("send", { sessionKey: "topic:parity-missing", message: "SCEN:plain", options: {} });
      expect(plain(other.events)).toEqual(plain(events));
      expect(String(events[0]?.[1][0])).toContain(missing);
    } finally {
      process.env.TOPICS_TURN_HOST_BIN = TURN_HOST;
      other.stop();
    }
  }, 40_000);
});

// ── The journal ─────────────────────────────────────────────────────────────

describe("the journal reader", () => {
  const written: string[] = [];
  const h = journalingHandler((l) => written.push(l), { now: () => 1000 });
  h.emit({ e: "start", v: 1, pid: 7, at: 1, model: "m-1" });
  h.emit({ e: "req", at: 2 });
  h.onTextDelta("Ciao ", "Ciao ");
  h.onTextDelta("😀", "Ciao 😀");
  h.onTextDelta("x", "restarted x");
  h.onThinkingStart!(); h.onThinkingDelta!("hm"); h.onThinkingEnd!();
  h.onToolStart("t1", "bash");
  h.onToolStart("t2", "read_file", { path: "a" });
  h.onToolExecStart!("t1"); h.onToolUpdate!("t1", "tail"); h.onToolArgsUpdate!("t1", { command: "ls" }, { partial: true }); h.onToolArgsUpdate!("t1", { command: "ls -l" });
  h.onToolActivity!("t1"); h.onToolActivity!("t1");
  h.onRetry!({ attempt: 1, maxAttempts: 3, delayMs: 5, reason: "429" });
  h.emit({ e: "refused", reason: "529" });
  h.onToolResult("t1", "out"); h.onToolResult("t2", "bad", true);
  h.emit({ e: "ask", id: "q1", name: "AskUserQuestion", input: { questions: [{ question: "Which?", header: "h", options: [{ label: "a" }, { label: "b" }] }] } });
  h.emit({ e: "ask", id: "q2", name: "bash", input: { command: "ls" } });
  h.emit({ e: "ask", id: "q3", name: "x", schema: { kind: "custom" } });
  h.emit({ e: "usage", u: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cacheWrite1h: 5 } });
  h.onCompaction!({ trigger: "auto", preTokens: 9, postTokens: 3 });
  h.onDone({ result: "ok", turnEnd: { end: "end_turn" } });
  h.emit({ e: "steered", items: [] });
  h.emit({ e: "end", history: [{ role: "user", content: "h" }], calibration: { charsPerToken: 3.5, calibrated: true } });
  const extra = ["not json\n", "\n", "[1]\n", "{\"e\":3}\n", "{\"e\":\"error\",\"msg\":\"late\"}\n", "{\"e\":\"aborted\"}\n", "{\"e\":\"text\",\"d\":\"cut"];

  test("folds the same lines, cut anywhere, into the same events and state", async () => {
    const bytes = Buffer.from(written.join("") + extra.join("") + "");
    for (const size of [1, 3, 7, 4096]) {
      const chunks: Buffer[] = [Buffer.from([0xff, 0x0a])];
      for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
      const events: Array<[string, unknown[]]> = [];
      const reader = journalReader(recorder(events), { onUsage: (u, m) => events.push(["usage", [u, m]]) });
      for (const c of chunks) reader.pushBytes(c);
      const mark = driver.events.length;
      const state = await driver.run("journal", { chunks: chunks.map((c) => c.toString("base64")) });
      expect(plain(driver.events.slice(mark))).toEqual(plain(events));
      const s = reader.state;
      expect(state).toEqual(plain({ started: s.started, model: s.model, terminal: s.terminal, end: s.end, openAsks: [...s.openAsks].sort(), rounds: s.rounds, lastRequestAt: s.lastRequestAt }));
    }
  }, 30_000);
});

// ── The pieces ──────────────────────────────────────────────────────────────

describe("the pure pieces", () => {
  test("how a detached turn ended", async () => {
    const cases: Array<[unknown, number | null]> = [
      [{ e: "done", m: { turnEnd: { end: "max_tokens" } } }, 0], [{ e: "done" }, 0], [{ e: "aborted", m: {} }, 0], [{ e: "aborted", m: { turnEnd: { end: "cancelled", cause: "user" } } }, 0],
      [{ e: "error", msg: "boom" }, 0], [null, 3], [null, null],
    ];
    for (const [terminal, exitCode] of cases) {
      expect(await driver.run("detachedEnd", { terminal, exitCode })).toEqual(plain(detached.detachedTurnEnd({ terminal: terminal as never, end: null, lastRequestAt: null, exitCode })));
    }
  });

  test("the host pool", async () => {
    for (const env of [{}, { TOPICS_TURN_HOST_POOL: "0" }, { TOPICS_TURN_HOST_POOL_MAX: "9", TOPICS_TURN_HOST_POOL_LIFETIME: "x" }, { TOPICS_TURN_HOST_POOL_MAX: "0", TOPICS_TURN_HOST_POOL_LIFETIME: " 7 " }]) {
      expect(await driver.run("pool", { env })).toEqual(detached.hostPool(env) ?? null);
    }
  });

  test("the host's log lines", async () => {
    const chunks = ["[native] round: ", "x=1\n  warning «è»\n\n", "y".repeat(2500) + "😀\n", "tail without newline"].map((c) => Buffer.from(c));
    const lines: Array<[string, string]> = [];
    const forward = detached.forwardHostLog("native:k", { out: (l) => lines.push(["out", l]), err: (l) => lines.push(["err", l]) });
    for (const c of chunks) forward(c);
    expect(await driver.run("hostLog", { id: "native:k", chunks: chunks.map((c) => c.toString("base64")) })).toEqual(lines);
  });

  test("where the binary is and what is said when it is missing", async () => {
    const sourceless = join(root, "install");
    const cases = [
      { env: {}, execPath: join(sourceless, "topics-server"), platform: "linux" },
      { env: { TOPICS_TURN_HOST_BIN: "/x/y" }, execPath: "/a/bun", platform: "linux" },
      { env: {}, execPath: "/nowhere/bun", platform: "linux" },
      { env: {}, execPath: "/nowhere/bun", platform: "win32" },
      { env: {}, execPath: TURN_HOST, platform: "linux" },
    ];
    for (const c of cases) {
      const bin = binary.turnHostBinary(c.env, { execPath: c.execPath, platform: c.platform as never });
      const got = await driver.run("hostBinary", { ...c, tree: REPO });
      expect(got).toEqual({ bin, missing: binary.missingHostMessage(bin, REPO), failed: binary.hostSpawnFailedMessage(bin, "why"), brokerOff: binary.BROKER_OFF_MESSAGE });
    }
  });

  test.skipIf(process.platform === "win32")("why a binary does not work", async () => {
    const make = (name: string, body: string, mode = 0o755) => {
      const p = join(root, name);
      writeFileSync(p, body);
      chmodSync(p, mode);
      return p;
    };
    const cases: Array<[string, number]> = [
      [TURN_HOST, 15_000], [make("dies", "#!/bin/sh\necho 'no luck «x»' >&2\nexit 3\n"), 15_000], [make("silent", "#!/bin/sh\nexit 2\n"), 15_000],
      [make("hangs", "#!/bin/sh\nexec sleep 30\n"), 1_500], [make("plain", "not a program", 0o644), 15_000], [join(root, "absent"), 15_000],
    ];
    for (const [bin, timeoutMs] of cases) {
      expect(await driver.run("probe", { bin, timeoutMs })).toBe(await binary.probeTurnHost(bin, timeoutMs));
    }
  }, 30_000);

  test("the system prompt", async () => {
    for (const workspace of [true, false]) for (const globalOrchestrator of [true, false]) for (const delegate of [true, false]) for (const base of [undefined, "", "BASE"]) {
      const a = nativeSystemPrompt({ base, workspace, globalOrchestrator, delegate, language: "LANG" });
      expect(await driver.run("systemPrompt", { base, workspace, globalOrchestrator, language: "LANG", delegation: delegate ? delegationPolicy() : null })).toBe(a);
    }
  });

  test("/compact on a long history, and refused while a turn runs", async () => {
    const history: any[] = [{ role: "user", content: "start" }];
    for (let i = 0; i < 12; i++) {
      history.push({ role: "assistant", content: [{ type: "text", text: `step ${i}` }, { type: "tool_use", id: `t${i}`, name: "read_file", input: { path: "f", note: "n".repeat(500) } }] });
      history.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "r".repeat(20_000) }] });
    }
    history.push({ role: "assistant", content: "end" });
    for (const [h, charsPerToken, busy] of [[history, 4, false], [history, 2.5, false], [history.slice(0, 1), 4, false], [history, 4, true]] as const) {
      const copy = structuredClone(h) as any[];
      const result = compactSessionNow({ history: copy, calibration: { charsPerToken, calibrated: true }, abort: busy ? new AbortController() : undefined });
      const got = await driver.run("compactHistory", { history: h, charsPerToken, busy });
      expect(got.result).toEqual(result);
      expect(got.history).toBe(JSON.stringify(copy));
    }
  });
});
