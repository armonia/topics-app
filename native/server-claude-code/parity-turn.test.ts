/**
 * @covers RUSTSRV-05
 * The `turn` area of the Rust port against Bun's own functions, on the same
 * inputs: the cases of `server/providers/claude/*.test.ts` for these files, the
 * recorded CLI sessions, and generated line sequences.
 *
 *   cargo build --manifest-path native/server-claude-code/Cargo.toml --bin driver_turn
 *   bun test ./native/server-claude-code/parity-turn.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import * as events from "../../server/providers/claude/events";
import * as bg from "../../server/providers/claude/background-work";
import * as shell from "../../server/providers/claude/background-shell";
import * as partial from "../../server/providers/claude/partial-input";
import * as pproc from "../../server/providers/claude/persistent-process";
import * as woken from "../../server/providers/claude/woken-turn";
import { isSubAgentToolName, SidechainTracker } from "../../server/providers/claude/sidechain-tracker";
import { readMonitorEnd, resolveWakeSource } from "../../server/providers/claude/wake-source";
import * as session from "../../server/providers/claude-code-session";
import { extractPartialToolArgs } from "../../server/providers/partial-tool-input";
import { detectUserInputRequest } from "../../server/providers/ask-user-detector";
import { hasPriorMessagesInDB } from "../../server/providers/claude/history-replay";
import { resolveInheritedMcp } from "../../server/providers/mcp-inheritance";
import { gatewayServerSpec } from "../../server/mcp/gateway/session-spec";
import { isSpawnedChildSession } from "../../server/lib/subagent-tool-policy";
import { claudeTranscriptPath, findClaudeTranscript } from "../../scripts/lib/usage/claude-transcript-path";
import { restoreSweptTranscript } from "../../server/lib/transcript-keeper";
import { forkStartFor } from "../../server/lib/chat-fork";
import { insertChatFork, readForkOrigin } from "../../server/lib/chat-fork-store";
import { insertSubagent } from "../../server/lib/subagent-store";
import { readDispatchBinding } from "../../server/services/agent-job-quota";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { issueSessionTokenFile, sessionTokenPath } from "../../scripts/lib/bridge/session-token";
import { topicsMcpBridgeLaunch } from "../../server/lib/topics-mcp-bridge-argv";
import { emitHumanHoldChange, humanHoldReleasedAt } from "../../server/lib/human-hold-events";
import { cancelled } from "../../server/providers/stop-reason";

const REPO = resolve(import.meta.dir, "../..");
const BINARY = join(import.meta.dir, "target", process.env.PARITY_PROFILE ?? "debug", "driver_turn");

const root = mkdtempSync(join(tmpdir(), "parity-turn-"));
const saved: Record<string, string | undefined> = {};
function setEnv(key: string, value: string | undefined): void {
  if (!(key in saved)) saved[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/** Every port of the driver, answered with Bun's own code. */
const PORTS: Record<string, (...args: any[]) => unknown> = {
  readBackgroundTasks: (e) => events.readBackgroundTasks(e),
  readParentToolUseId: (e) => events.readParentToolUseId(e),
  decodePartialStreamEvent: (e) => events.decodePartialStreamEvent(e),
  parseToolInputBuffer: (b) => events.parseToolInputBuffer(b),
  extractPartialToolArgs: (name, b) => extractPartialToolArgs(name, b),
  detectUserInputRequest: (name, input) => detectUserInputRequest({ name, input }),
  isSpawnedChildSession: (k) => isSpawnedChildSession(k),
  claudeTranscriptPath: (cwd, id) => claudeTranscriptPath(cwd, id),
  findClaudeTranscript: (cwd, id) => findClaudeTranscript(cwd, id),
  restoreSweptTranscript: (ws, id, who) => restoreSweptTranscript(getDatabase(), ws, id, who),
  forkStart: (key, id, exists) => {
    const origin = readForkOrigin(getDatabase(), key);
    return origin ? forkStartFor(origin, id, exists) : null;
  },
  hasPriorMessagesInDB: (k) => hasPriorMessagesInDB(k),
  isDispatched: (k) => readDispatchBinding(getDatabase(), k).dispatched,
  topicsHome: () => topicsHome(),
  issueSessionTokenFile: (home, key) => issueSessionTokenFile(home, key),
  topicsMcpBridgeLaunch: (flags) => topicsMcpBridgeLaunch(flags),
  resolveInheritedMcp: () => resolveInheritedMcp(),
  gatewayServerSpec: (base, home) => gatewayServerSpec(base, home),
  humanHoldReleasedAt: (k) => humanHoldReleasedAt(k) ?? null,
  cancelled: (cause, detail) => cancelled(cause, detail ?? undefined),
};

let child: ReturnType<typeof spawnDriver>;
function spawnDriver() {
  return Bun.spawn([BINARY], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env } });
}
let reader: ReadableStreamDefaultReader<Uint8Array>;
let pending = "";
const decoder = new TextDecoder();

async function readLine(): Promise<string> {
  for (;;) {
    const at = pending.indexOf("\n");
    if (at >= 0) {
      const line = pending.slice(0, at);
      pending = pending.slice(at + 1);
      return line;
    }
    const chunk = await reader.read();
    if (chunk.done) throw new Error("the driver exited");
    pending += decoder.decode(chunk.value, { stream: true });
  }
}

async function rust(op: string, fields: Record<string, unknown> = {}): Promise<any> {
  child.stdin.write(`${JSON.stringify({ op, ...fields })}\n`);
  child.stdin.flush();
  for (;;) {
    const line = await readLine();
    // The library logs on stdout where Bun uses `console.log`.
    if (!line.startsWith("{")) continue;
    const reply = JSON.parse(line);
    if (reply.call) {
      const ret = PORTS[reply.call]!(...reply.args);
      child.stdin.write(`${JSON.stringify({ ret: ret ?? null })}\n`);
      child.stdin.flush();
      continue;
    }
    if (reply.error !== undefined) throw new Error(reply.error);
    return reply.ok;
  }
}

/** Equal as JSON text: same values and same key order. */
function same(got: unknown, expected: unknown, what = ""): void {
  expect(`${what} ${JSON.stringify(got)}`).toBe(`${what} ${JSON.stringify(expected === undefined ? null : expected)}`);
}

beforeAll(() => {
  if (!existsSync(BINARY)) throw new Error(`build the driver first: ${BINARY}`);
  setEnv("HOME", join(root, "home"));
  setEnv("TMPDIR", join(root, "tmp"));
  setEnv("TOPICS_HOME", join(root, "topics-home"));
  setEnv("DATA_DIR", join(root, "data"));
  setEnv("TOPICS_MCP_CONFIG_FILE", join(root, "claude.json"));
  setEnv("PORT", "4111");
  setEnv("NO_TLS", "1");
  for (const dir of ["home", "tmp", "topics-home", "data"]) mkdirSync(join(root, dir), { recursive: true });
  try { closeDatabase(); } catch { /* none open */ }
  initDatabase(REPO, root);
  child = spawnDriver();
  reader = child.stdout.getReader();
});

afterAll(() => {
  child?.kill();
  try { closeDatabase(); } catch { /* cleanup */ }
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- background work

function dumpWork(w: bg.BackgroundWork) {
  return {
    tasks: [...w.tasks].map(([id, t]) => [id, t.type, t.description, t.startedAt ?? null]),
    facts: [...w.facts].map(([id, f]) => [id, f.toolUseId ?? null, f.subagent, f.listed, !!f.monitor, f.startedAt ?? null, f.description ?? null]),
    crons: [...w.crons].map(([id, c]) => [id, c.recurring, c.armedAt, c.schedule]),
    lastSignalAt: w.lastSignalAt,
    wakeQueuedAt: w.wakeQueuedAt,
    wakeDueBy: w.wakeDueBy,
    monitorCalls: [...w.monitorCalls].sort(),
    cronCalls: [...w.cronCalls].sort(),
    commands: [...w.commands],
    fired: [...w.fired],
    commandStarted: w.commandStarted,
    lastReport: w.lastReport ? [w.lastReport.description, w.lastReport.monitor, w.lastReport.end ?? null, w.lastReport.at] : null,
    turnEndedAt: w.turnEndedAt,
    initAt: w.initAt,
    cliCwd: w.cliCwd ?? null,
    cliSessionId: w.cliSessionId ?? null,
  };
}

function answers(w: bg.BackgroundWork | undefined, now: number) {
  return {
    until: bg.wakeQueuedUntil(w),
    queued: bg.isWakeQueued(w, now),
    live: bg.hasLiveTasks(w, now),
    task: bg.hasTaskWork(w, now),
    cron: bg.hasArmedCron(w, now),
    alive: bg.isBackgroundWorkAlive(w, now),
    describe: bg.describeBackgroundWork(w, now),
    key: bg.backgroundWorkKey(w),
    attention: bg.attentionBackgroundOf(w, now),
    silent: bg.closedWork(w, "silent"),
    stuck: bg.closedWork(w, "stuck-turn"),
  };
}

/** The driver writes `dumpWork` and `answers` with its own key order for maps: compare sorted keys only there. */
function canon(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canon(v)]));
  }
  return value;
}

type Step = { event: unknown; now: number; unattended: boolean };

/** Folds `steps` on both sides, comparing state and every answer after each line, then at later clocks. */
async function fold(steps: Step[], later: number[] = []): Promise<bg.BackgroundWork> {
  await rust("work.reset");
  const work = bg.newBackgroundWork();
  let last = 0;
  for (const [i, step] of steps.entries()) {
    bg.noteBackgroundLine(work, step.event, step.now, { unattended: step.unattended });
    const got = await rust("work.line", step);
    same(canon(got), canon({ work: dumpWork(work), answers: answers(work, step.now) }), `line ${i}`);
    last = step.now;
  }
  for (const delta of [0, 1, 2_000, 59_999, 60_000, bg.BACKGROUND_WORK_CAP_MS - 1, bg.BACKGROUND_WORK_CAP_MS, ...later]) {
    same(canon(await rust("work.answers", { now: last + delta })), canon(answers(work, last + delta)), `after +${delta}`);
  }
  return work;
}

const ndjson = (name: string) =>
  readFileSync(join(REPO, "tests/fixtures", name), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

const snapshot = (tasks: unknown[]) => ({ type: "system", subtype: "background_tasks_changed", tasks });
const started = (task_id: string, tool_use_id: string, extra: object = {}) =>
  ({ type: "system", subtype: "task_started", task_id, tool_use_id, task_type: "local_bash", ...extra });
const notification = (task_id: string, extra: object = {}) => ({ type: "system", subtype: "task_notification", task_id, status: "completed", ...extra });
const use = (id: string, name: string, input: object = {}) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const cronResult = (call: string, id: string, recurring: boolean, at: number, extra: object = {}) => ({
  type: "user",
  timestamp: new Date(at).toISOString(),
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: call }] },
  tool_use_result: { id, humanSchedule: "*/10 * * * *", recurring, durable: false, ...extra },
});
const lifecycle = (command_uuid: string | undefined, state: string) => ({ type: "command_lifecycle", command_uuid, state });
const init = (extra: object = {}) => ({ type: "system", subtype: "init", ...extra });
const task = (task_id: string, description = "suite", task_type = "local_bash", extra: object = {}) => ({ task_id, task_type, description, ...extra });

function seeded(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed >>> 7;
  };
}

function randomSteps(seed: number, length: number): Step[] {
  const next = seeded(seed);
  const pick = <T>(list: T[]) => list[next() % list.length]!;
  const ids = ["t1", "t2", "t3", "7", "wake"];
  const calls = ["c1", "c2", "c3"];
  const T0 = 1_700_000_000_000;
  let now = T0;
  return Array.from({ length }, () => {
    now += pick([0, 5, 500, 3_000, 61_000, 1_000_000, 4_000_000]);
    const event = pick<() => unknown>([
      () => snapshot(Array.from({ length: next() % 4 }, () => task(pick(ids), pick(["suite", "", "watch"]), pick(["local_bash", "local_agent", "local_workflow", "x"]), next() % 5 === 0 ? { ambient: true } : {}))),
      () => started(pick(ids), pick(calls), pick([{}, { owned_by_subagent: true }, { description: "named" }, { tool_use_id: "" }])),
      () => notification(pick(ids), pick([{}, { summary: 'Monitor "m" stream ended' }, { summary: "done" }, { summary: 'Monitor "m" script failed (exit -1)' }])),
      () => ({ type: "system", subtype: "task_updated", task_id: pick(ids) }),
      () => use(pick(calls), pick(["Monitor", "CronCreate", "Bash"])),
      () => use("d", "CronDelete", { id: pick(["k1", "k2"]) }),
      () => cronResult(pick(calls), pick(["k1", "k2", "k3"]), next() % 2 === 0, now - pick([0, 10_000, 8_000_000]), pick([{}, { durable: true }, { humanSchedule: 3 }])),
      () => lifecycle(pick(["u1", "u2", "u3", "u4", undefined]), pick(["queued", "started", "done"])),
      () => ({ type: "result", result: pick(["ok", "waiting for message", 3]) }),
      () => init(pick([{}, { cwd: "/w", session_id: "s" }, { cwd: "", session_id: 1 }])),
      () => ({ type: "tool_progress", parent_tool_use_id: pick(calls) }),
      () => ({ type: "assistant", parent_tool_use_id: pick([...calls, ""]), message: { content: "x" } }),
    ])();
    return { event, now, unattended: next() % 2 === 0 };
  });
}

describe("background work", () => {
  test("the recorded background session, one second a line", async () => {
    const lines = ndjson("claude-cli-2.1.282-background-work.ndjson");
    const first = lines.findIndex((e) => e.type === "result");
    await fold(lines.map((event, i) => ({ event, now: 1_000_000 + (i + 1) * 1_000, unattended: i > first })));
  });

  test("the recorded session cron, folded, then folded again by a replay", async () => {
    // Each line keeps the recorder's `{"__t":ms}` prefix before the event.
    const lines = readFileSync(join(REPO, "tests/fixtures/claude-cli-2.1.282-session-cron.ndjson"), "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => {
        const [t, json] = l.split("\t");
        return { at: JSON.parse(t!).__t as number, event: JSON.parse(json!) };
      });
    const scheduled = lines.findIndex((l) => l.event.type === "result");
    const arm = lines.find((l) => l.event.type === "user" && l.event.tool_use_result?.id)!;
    const sent = Date.parse(arm.event.timestamp) - arm.at;
    for (const shift of [0, 3 * 60 * 60_000]) {
      const steps = lines.map((l, i) => ({ event: l.event, now: sent + l.at + shift, unattended: i > scheduled }));
      await fold([...steps, ...steps], [20 * 60_000]);
      await fold(steps.slice(0, scheduled + 1));
    }
  });

  test("the recorded Monitor wakes", async () => {
    const lines = ndjson("claude-cli-2.1.285-monitor-wakes.ndjson").map((l: any) => l.event ?? l);
    await fold(lines.map((event, i) => ({ event, now: 2_000_000 + i * 700, unattended: true })));
  });

  test("the cases of background-work.test.ts", async () => {
    const u = (event: unknown, now: number) => ({ event, now, unattended: true });
    const a = (event: unknown, now: number) => ({ event, now, unattended: false });
    // Ambient entries, then a change that is only ambient.
    await fold([u(snapshot([task("d1", "dream", "dream", { ambient: true })]), 10), u(snapshot([task("d1", "dream", "dream", { ambient: true }), task("b1")]), 12)]);
    await fold([u(snapshot([task("b1")]), 10), u(snapshot([task("b1"), task("d1", "dream", "dream", { ambient: true })]), 5_000), u(snapshot([task("b1"), task("b2", "build")]), 6_000)]);
    // Heartbeats of a listed and of a foreground task.
    const beat = (p: string) => ({ type: "tool_progress", parent_tool_use_id: p, heartbeat: true });
    await fold([u(snapshot([task("b1")]), 10), u(started("b1", "toolu_bg"), 11), a(started("fg", "toolu_fg"), 12), a(beat("toolu_fg"), 500), u(beat("toolu_bg"), 600)]);
    // Who queues a wake.
    await fold([u(snapshot([task("b1"), task("s1", "the agent's wait")]), 10), u(started("b1", "toolu_b1"), 10), u(started("s1", "toolu_s1", { owned_by_subagent: true }), 10),
      a(started("fg", "toolu_fg"), 11), a(notification("fg"), 20), u(notification("s1"), 21), u(snapshot([]), 30), u(notification("b1"), 30), u(init(), 32)]);
    // A wake keeps a listed Monitor only.
    await fold([u(snapshot([task("b1", "lost suite")]), 10), u(started("b1", "toolu_bash"), 10), u(init(), 5_000), a(use("toolu_mon", "Monitor"), 6_000),
      a(snapshot([task("b1", "lost suite"), task("m1", "watch the log")]), 6_000), a(started("m1", "toolu_mon"), 6_000), u(init(), 9_000), a(init(), 14_000)]);
    // Crons: recurring with fires, deletion, a double fire, a peer's message, durable.
    const t0 = 50_000_000;
    const arm = (id: string, recurring: boolean, extra: object = {}) => [a(use(`toolu_${id}`, "CronCreate"), t0), a(cronResult(`toolu_${id}`, id, recurring, t0, extra), t0)];
    await fold([...arm("c1", true), ...Array.from({ length: 11 }, (_, i) => u(lifecycle("c-1", "started"), t0 + (i + 1) * 600_000))]);
    await fold([...arm("c1", true), a(use("toolu_d1", "CronDelete", { id: "c1" }), t0 + 10_000)]);
    await fold([...arm("a", false), ...arm("b", false), u(lifecycle("c-1", "started"), t0 + 10_000), u(lifecycle("c-1", "started"), t0 + 10_001)]);
    await fold([...arm("a", false), u(lifecycle("peer-1", "queued"), t0 + 10_000), u(lifecycle("peer-1", "started"), t0 + 10_001)]);
    await fold([...arm("d", true, { durable: true })]);
    // A silent Monitor next to a recurring cron's fires.
    const steps: Step[] = [a(use("toolu_mon", "Monitor"), t0), a(snapshot([task("m1", "watch the log")]), t0), a(started("m1", "toolu_mon"), t0), ...arm("c1", true)];
    for (let t = t0 + 600_000, n = 0; n < 40; t += 600_000, n++) steps.push({ event: lifecycle(`fire-${n}`, "started"), now: t, unattended: n > 0 }, u(init(), t + 182));
    await fold([...steps, u(init(), t0 + 24 * 60 * 60_000)]);
  });

  test("a replay dated by the child's last write", async () => {
    for (const at of [1_000, 4_999_999, 9_000_000]) {
      const work = await fold([snapshot([task("b1")]), started("b1", "toolu_b1"), snapshot([task("b2")]), notification("b1")].map((event) => ({ event, now: 5_000_000, unattended: true })));
      bg.datedByLastWrite(work, at);
      same(canon(await rust("work.date", { at })), canon(dumpWork(work)));
    }
    same(canon(await rust("work.answers", { none: true, now: 5 })), canon(answers(undefined, 5)));
  });

  test("generated line sequences", async () => {
    for (let seed = 1; seed <= 60; seed++) await fold(randomSteps(seed, 60));
  }, 60_000);
});

// ---------------------------------------------------------------- sidechain

describe("sidechain tracker", () => {
  let tracker = new SidechainTracker();
  async function step(fn: string, f: { id?: string; child?: string; name?: string; text?: string; input?: unknown; isError?: boolean }) {
    let out: unknown = null;
    const id = f.id ?? "";
    if (fn === "reset") tracker = new SidechainTracker();
    if (fn === "register") tracker.registerParent(id, f.input);
    if (fn === "update") tracker.updateParentInput(id, f.input);
    if (fn === "text") out = tracker.recordChildText(id, f.text!);
    if (fn === "use") out = tracker.recordChildToolUse(id, f.child!, f.name!, f.input);
    if (fn === "result") out = tracker.recordChildToolResult(f.child!, f.text!, !!f.isError);
    if (fn === "finish") out = tracker.finish(id, f.text!);
    if (fn === "delete") tracker.delete(id);
    const expected = { out, snapshot: tracker.snapshot(id), pending: tracker.listPendingParents(), has: tracker.has(id) };
    same(canon(await rust("chain", { fn, ...f })), canon(expected), `${fn} ${JSON.stringify(f).slice(0, 80)}`);
  }

  test("tool summaries, results and truncation", async () => {
    await step("reset", {});
    await step("use", { id: "x", child: "c", name: "Read", input: {} });
    await step("result", { child: "c", text: "ok" });
    await step("register", { id: "p", input: { subagent_type: "", description: 3 } });
    await step("register", { id: "p", input: { subagent_type: "Second" } });
    await step("update", { id: "p", input: { subagent_type: "Explore", description: "find" } });
    await step("update", { id: "q", input: { description: "lazy" } });
    const inputs: unknown[] = [
      { command: "ls -la" }, { file_path: "/a/b.ts" }, { filePath: "f" }, { path: "p" }, { pattern: "TODO" }, { query: "q" }, { url: "https://example.com" },
      { description: "d" }, { prompt: "pr" }, { todos: [1, 2] }, { b: "", z: "v", 1: "one" }, {}, [], ["", "second"], null, "text", { command: "" },
      { command: "x".repeat(500) }, { command: "è".repeat(160) }, { command: "y".repeat(151) }, { command: "y".repeat(152) },
    ];
    for (const [i, input] of inputs.entries()) {
      await step("use", { id: "p", child: `c${i}`, name: i % 2 ? "Bash" : "mcp__Omega-Memory__omega_query", input });
      await step("result", { id: "p", child: `c${i}`, text: i % 3 ? "  12 files \nfoo" : "", isError: i % 4 === 0 });
    }
    await step("use", { id: "p", child: "bare", name: "mcp__only", input: {} });
    await step("result", { id: "p", child: "bare", text: "r".repeat(300) });
    await step("text", { id: "p", text: "" });
    await step("text", { id: "p", text: "talk ".repeat(50) });
    await step("finish", { id: "p", text: "FINAL" });
    await step("finish", { id: "q", text: "FINAL" });
    await step("finish", { id: "ghost", text: "x" });
    await step("delete", { id: "p" });
    await step("result", { child: "c0", text: "late" });
    for (const name of ["Task", "Agent", "task"]) same(await rust("isSubAgent", { name }), isSubAgentToolName(name));
  });

  test("the 200-row cap keeps running calls pointing at their own rows", async () => {
    await step("reset", {});
    await step("register", { id: "p", input: {} });
    await step("text", { id: "p", text: "first" });
    await step("use", { id: "p", child: "c-old", name: "Read", input: { file_path: "old.ts" } });
    for (let i = 0; i < 198; i++) await step("text", { id: "p", text: `chunk ${i}` });
    await step("use", { id: "p", child: "c-new", name: "Read", input: { file_path: "new.ts" } });
    await step("result", { id: "p", child: "c-old", text: "ok" });
    for (let i = 0; i < 230; i++) await step("use", { id: "p", child: `r${i}`, name: "Read", input: { file_path: `f${i}` } });
    await step("result", { id: "p", child: "r0", text: "gone" });
    await step("result", { id: "p", child: "r229", text: "kept" });
  }, 60_000);
});

// ---------------------------------------------------------------- background shells

describe("background shells", () => {
  const CURRENT =
    "Command running in background with ID: b68urh4wy. Output is being written to: /x/b68urh4wy.output. If it exits while you are still working you will be notified.";
  const results = [
    CURRENT, "Command running in background with ID: bash_1", '{"shell_id":"abc-123","status":"running"}', '{"bash_id":"xyz"}', "started bash_42 in the background",
    "", "done", "ID ...", "id=..x.. ID: BASH_9...", "xid: 4 pid 7", "ID\n  q.r", "Output is being written to: ...", "OUTPUT IS BEING WRITTEN TO:\t/T/À.log.",
    "<status>running</status>", "<status>completed</status>\n<exit_code>0</exit_code>", "<status> Completed </status><exitcode> -0 </exitcode>",
    "<status>completed</status>\n<exit_code>1</exit_code>", "<STATUS>killed</STATUS>", "<status>error</status>", '{"status":"in_progress","exitCode":3}',
    '{"status":"done","exit_code": 99999999999999999999}', "qualche riga di output", "<status>boh</status>",
    "<status>running</status>\n<timestamp>2026-07-29T10:00:00Z</timestamp>\n<stdout>\ncompilato in 2s\n</stdout>\n<stderr>warning: deprecato</stderr>",
    "<status>x <status>y</status> z</status> tail", "<Timestamp>a</TIMESTAMP><exit_code>1</exitcode>body</exit_code>", "<<status>a</status>>è</STDOUT>",
    "\ufeff riga uno\nriga due \u0085", "<status>unclosed <stdout>",
  ];

  test("every parser on every announcement", async () => {
    for (const result of results) {
      same(await rust("shell.parse", { result }), [
        shell.parseBackgroundShellId(result), shell.parseBackgroundShellOutputPath(result), shell.parseShellStatus(result), shell.parseShellOutput(result),
      ], JSON.stringify(result));
    }
    same(await rust("shell.parse", {}), [shell.parseBackgroundShellId(undefined), null, null, shell.parseShellOutput(undefined)]);
  });

  test("what a result does to the registry", async () => {
    const details: any[] = [
      null, { type: "shell", command: "sleep 60", background: true }, { type: "shell", command: "s", cwd: "/w", background: true }, { type: "shell", cwd: "", background: true },
      { type: "shell", command: "s", background: "true" }, { type: "bash_output", shellId: "b1" }, { type: "bash_output" }, { type: "kill_shell", shellId: "b1" },
      { type: "kill_shell", shellId: "" }, { type: "read", path: "x" },
    ];
    for (const detail of details) {
      for (const result of [CURRENT, "<status>completed</status><exit_code>2</exit_code>out", "nothing"]) {
        for (const isError of [false, true]) {
          const expected = shell.classifyShellToolResult(detail ?? undefined, result, isError);
          same(canon(await rust("shell", { detail, result, isError })), canon(expected), JSON.stringify([detail, result, isError]));
        }
      }
    }
  });
});

// ---------------------------------------------------------------- the process record

function bunRecord(): pproc.PersistentProcess {
  return {
    sessionKey: "topic:parity", streamHandler: null, pendingReject: null, pendingResolve: null, fullText: "", activeToolCalls: new Set(),
    pendingInputs: new Map(), sidechain: new SidechainTracker(), lastEventAt: 0,
  } as unknown as pproc.PersistentProcess;
}

function dumpRecord(pp: any) {
  return {
    fullText: pp.fullText,
    streamedText: pp.streamedText ?? null,
    active: [...pp.activeToolCalls].sort(),
    finalized: [...(pp.argsFinalized ?? [])].sort(),
    pending: [...pp.pendingInputs].map(([id, p]: any) => [id, p.sessionKey, p.schema]),
    parents: pp.sidechain.listPendingParents(),
    held: pp.wokenBuffer ? pp.wokenBuffer.map((h: any) => [h.event, h.at ?? null]) : null,
    declined: pp.declinedTurn === true,
    ended: pp.bufferedTurnEnded === true,
    wokenFrom: pp.wokenFrom ?? null,
  };
}

const HANDLER_METHODS = ["onTextDelta", "onThinkingStart", "onThinkingEnd", "onToolStart", "onToolActivity", "onToolArgsUpdate", "onUserInputRequired"];
function recorder() {
  const seen: unknown[] = [];
  const handler = Object.fromEntries(HANDLER_METHODS.map((m) => [m, (...args: unknown[]) => seen.push([m, args])]));
  return { handler: handler as any, take: () => seen.splice(0) };
}

describe("partial input", () => {
  const stream = (event: object, parent?: string) => ({ type: "stream_event", event, ...(parent ? { parent_tool_use_id: parent } : {}) });
  const startTool = (index: number, id: string, name: string) => stream({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } });
  const delta = (index: number, partial_json: string) => stream({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } });
  const text = (t: string) => stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } });
  const stop = (index: number) => stream({ type: "content_block_stop", index });
  const question = { questions: [{ question: "q", options: [{ label: "a" }, { label: "b" }] }] };

  const lines = [
    text("Hel"), text("lo"), stream({ type: "content_block_start", index: 1, content_block: { type: "thinking" } }), stop(1),
    startTool(2, "t1", "Write"), delta(2, '{"file_path":"/a'), delta(2, '.ts","content":"x'), delta(2, 'yz"}'), stop(2), startTool(2, "t1", "Write"), delta(2, "{}"), stop(2),
    startTool(3, "a1", "Agent"), delta(3, '{"description":"look","subagent_type":"scout"}'), stop(3),
    startTool(4, "q1", "mcp__topics__ask_user_question"), delta(4, JSON.stringify(question)), stop(4),
    startTool(5, "t5", "Bash"), delta(5, '{"command":'), stop(5), startTool(6, "t6", "Bash"), stop(6), delta(9, "x"), stop(9),
    stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "child" } }, "a1"), { type: "other" },
  ];

  async function run(overrides: Record<string, unknown>, extra: { noHandler?: boolean; sessionKey?: string | null } = {}) {
    await rust("pp.reset", { now: 0 });
    await rust("pp.set", { set: overrides });
    const pp: any = bunRecord();
    Object.assign(pp, overrides);
    const { handler, take } = recorder();
    const sessionKey = extra.sessionKey === undefined ? "topic:a-real-chat" : extra.sessionKey;
    let now = 1_000;
    const realNow = Date.now;
    try {
      for (const [i, event] of lines.entries()) {
        now += i % 2 ? 60 : 10;
        Date.now = () => now;
        partial.handlePartialStreamEvent(pp, event, extra.noHandler ? null : handler, () => sessionKey);
        Date.now = realNow;
        const got = await rust("partial", { event, now, noHandler: !!extra.noHandler, sessionKey });
        same(canon(got), canon({ events: take(), record: dumpRecord(pp) }), `line ${i}`);
      }
    } finally {
      Date.now = realNow;
    }
  }

  test("a turn's partials, live, silent, on a command and with no handler", async () => {
    await run({});
    await run({ replaySilent: true });
    await run({ commandTurn: "compact" });
    await run({}, { noHandler: true });
    await run({}, { sessionKey: null });
  });

  test("the complete input is delivered once; a spawned child's question never surfaces", async () => {
    insertSubagent(getDatabase(), {
      id: "cli-child-ask-1", parentSessionKey: "topic:parent", name: "scout", model: "sonnet", agentType: "scout", effort: "low",
      promptSnippet: "look", cwd: root, branch: null, claudeSessionId: "cli-child-ask-1", createdAt: new Date().toISOString(),
    });
    for (const sessionKey of ["cli-child-ask-1", "topic:a-real-chat"]) {
      await rust("pp.reset", { now: 0 });
      const pp: any = bunRecord();
      const { handler, take } = recorder();
      for (const [id, name, args] of [["tool-1", "Bash", { command: "ls" }], ["tool-1", "Bash", { command: "ls" }], ["ask", "mcp__topics__ask_user_question", question]] as const) {
        partial.finalizeToolArgs(pp, handler, id, name, args, () => sessionKey);
        same(canon(await rust("finalize", { id, name, args, sessionKey, now: 5 })), canon({ events: take(), record: dumpRecord(pp) }), `${sessionKey} ${id}`);
      }
    }
  });
});

describe("clocks and kills", () => {
  test("turn in flight, busy for a send, quiet since", async () => {
    const flags = ["handler", "pendingSend", "wokenBuffer", "declinedTurn", "cliTurnOpen"];
    emitHumanHoldChange({ sessionKey: "topic:parity", phase: "released", source: "ask" });
    const held = humanHoldReleasedAt("topic:parity")!;
    for (let mask = 0; mask < 32; mask++) {
      for (const wakeQueuedAt of [null, 9_000, 7_000]) {
        const set: Record<string, unknown> = Object.fromEntries(flags.map((f, i) => [f, !!(mask & (1 << i))]));
        await rust("pp.reset", { now: 0 });
        await rust("pp.set", { set: { ...set, lastEventAt: held - 10, apiRetryAt: mask % 2 ? held + mask : null, ...(wakeQueuedAt ? { wakeQueuedAt } : {}) } });
        const pp: any = bunRecord();
        const handler = {} as any;
        Object.assign(pp, {
          streamHandler: set.handler ? handler : null, pendingReject: set.pendingSend ? () => {} : null, wokenBuffer: set.wokenBuffer ? [] : null,
          declinedTurn: set.declinedTurn, cliTurnOpen: set.cliTurnOpen, background: wakeQueuedAt ? { wakeQueuedAt } : undefined,
          lastEventAt: held - 10, lastApiRetry: mask % 2 ? { at: held + mask } : undefined,
        });
        same(await rust("pp.clocks", { now: 10_000 }), {
          inFlight: pproc.turnInFlight(pp),
          busySame: pproc.cliBusyForSend(pp, set.handler ? handler : ({} as any), 10_000),
          busyOther: pproc.cliBusyForSend(pp, {} as any, 10_000),
          own: pproc.cliInOwnTurn(pp),
          quiet: pproc.quietSince(pp, "topic:parity"),
        }, `${mask} ${wakeQueuedAt}`);
      }
    }
  });

  test("how a killed turn ends", async () => {
    for (const cause of Object.keys(pproc.KILL_CAUSE_TEXT) as pproc.KillCause[]) {
      for (const hasOnAborted of [true, false]) {
        const err = new pproc.ProcessKilledError(cause);
        let got: unknown[] = [];
        const handler: any = { onError: (m: string) => (got = ["onError", [m]]) };
        if (hasOnAborted) handler.onAborted = (info: unknown) => (got = ["onAborted", [info]]);
        pproc.endKilledTurn(handler, err);
        same(canon(await rust("killed", { cause, hasOnAborted })), canon([...got, err.notice]), cause);
      }
    }
  });

  test("a refused resume or fork", async () => {
    const texts = [
      "Session not found", "session  does\nnot exist", "SESSION DOES NOT EXIST", "No such session", "Could not find session", "session id abc not found",
      "session id a\nnot found", "No conversation found with session ID: x", "No message found with message.uuid of: y", "error: unknown option '--fork-session'",
      "unknown option --resume-session-at", "unknown option --model", "all fine", "ſession not found",
    ];
    for (const text of texts) {
      for (const fork of [false, true]) {
        const meta = { claudeSessionId: "s", isNewSession: false, forkFrom: fork ? { sessionId: "p", atUuid: "u" } : null };
        same(await rust("failedStart", { text, fork }), [session.looksLikeMissingSessionError(text), session.looksLikeFailedStart(meta, text)], text);
      }
    }
  });
});

// ---------------------------------------------------------------- woken turns

describe("woken turns", () => {
  const KINDS = ["compaction", "noise", "rate_limit", "partial", "result", "content", "unknown"] as const;

  test("which line opens a turn", async () => {
    for (const kind of KINDS) {
      for (let mask = 0; mask < 32; mask++) {
        const flags = ["hasHandler", "replayMute", "replaySilent", "subagent", "wakeHeld"];
        const args: any = { kind, ...Object.fromEntries(flags.map((f, i) => [f, !!(mask & (1 << i))])) };
        same(await rust("isWoken", args), woken.isWokenTurnLine(args), JSON.stringify(args));
      }
    }
  });

  test("hold, decline, adopt, abandon, drain", async () => {
    const answers = ["yes", "no", "throw", "adopt", "none"];
    for (let seed = 1; seed <= 80; seed++) {
      const next = seeded(seed);
      await rust("pp.reset", { now: 0 });
      const pp: any = bunRecord();
      const abandons: Array<() => void> = [];
      for (let i = 0; i < 40; i++) {
        const what = next() % 6;
        const kind = KINDS[next() % KINDS.length]!;
        const event = { i, type: kind, ...(next() % 4 === 0 ? { result: "waiting for message" } : {}) };
        const at = next() % 3 === 0 ? undefined : i * 10;
        const where = `seed ${seed} step ${i} op ${what}`;
        if (what <= 1) {
          const answer = answers[next() % answers.length]!;
          const asked: unknown[] = [];
          const observer: woken.WakeObserver = (key, source, abandon) => {
            asked.push([key, source]);
            abandons.push(abandon);
            if (answer === "no") return false;
            if (answer === "throw") throw new Error("boom");
            if (answer === "adopt") { pp.streamHandler = {}; woken.drainWoken(pp, () => {}); return; }
            return true;
          };
          const held = woken.bufferWoken(pp, event, answer === "none" ? null : observer, at);
          same(canon(await rust("woken.buffer", { event, answer, at })), canon({ held, asked, record: dumpRecord(pp) }), where);
        } else if (what === 2 && abandons.length) {
          const ticket = next() % abandons.length;
          abandons[ticket]!();
          same(canon(await rust("woken.abandon", { ticket })), canon(dumpRecord(pp)), where);
        } else if (what === 3) {
          pp.lineStartOffset = i;
          await rust("pp.set", { set: { lineStartOffset: i } });
          const fate = woken.unattendedLineFate(pp, event, kind);
          same(canon(await rust("woken.fate", { event, kind })), canon({ fate, record: dumpRecord(pp) }), where);
        } else if (what === 4) {
          const seen: unknown[] = [];
          woken.drainWoken(pp, (ev) => seen.push([ev, pp.lineStartOffset ?? null]));
          same(canon(await rust("woken.drain")), canon({ seen, offset: pp.lineStartOffset ?? null, record: dumpRecord(pp) }), where);
        } else {
          const handler = next() % 2 === 0;
          pp.streamHandler = handler ? {} : null;
          await rust("pp.set", { set: { handler } });
        }
      }
    }
  }, 60_000);

  test("past the bound only partial lines are dropped", async () => {
    await rust("pp.reset", { now: 0 });
    const pp: any = bunRecord();
    for (let i = 0; i < woken.WOKEN_BUFFER_MAX + 4; i++) {
      const event = i % 2 ? { i, type: "stream_event" } : { i };
      const held = woken.bufferWoken(pp, event, () => true, i);
      const got = await rust("woken.buffer", { event, answer: "yes", at: i });
      expect(got.held).toBe(held);
      expect(got.record.held.length).toBe(pp.wokenBuffer.length);
    }
  });

  test("the banners", async () => {
    const sources: unknown[] = [
      [{ source: "monitor", label: " probe-mon ", end: "stream ended", text: "EVT-TWO" }], [{ source: "monitor", label: "m", text: "EVT-ONE" }],
      [{ source: "task", label: "t", end: "stopped", text: "" }, null, { source: "other", label: "x" }, { source: "task", label: "  " }, 4], [], [{}],
      "  a label ", "", null, 7, { source: "monitor" },
    ];
    for (const source of sources) {
      for (const isWoken of [true, false]) same(await rust("banner", { source, woken: isWoken }), woken.cartelloRisveglio(isWoken, source), JSON.stringify(source));
    }
    const exits: unknown[] = [
      { processId: "p-1", exitCode: 0, label: "CMDJOB", lastLine: "  done 42 " }, { processId: "p-2", exitCode: null, label: "sleep 5" }, { processId: "p-3", exitCode: "1", label: 4 },
      { exitCode: 0, label: "x" }, { processId: "" }, { processId: 3 }, null, "p", [],
    ];
    for (const exit of exits) same(await rust("commandBanner", { exit }), woken.commandWakeBanner(exit), JSON.stringify(exit));
  });
});

// ---------------------------------------------------------------- wake source

describe("wake source", () => {
  const CWD = `/wake-parity/${process.pid}-${Date.now()}`;
  const dirs = new Set<string>();
  afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

  function transcript(id: string): string {
    const path = claudeTranscriptPath(CWD, id);
    mkdirSync(dirname(path), { recursive: true });
    dirs.add(dirname(path));
    return path;
  }

  /** Both sides resolve the same wake twice: the second finds its sources spent. */
  async function wake(lines: Step[]) {
    const work = await fold(lines);
    for (let i = 0; i < 2; i++) same(await rust("work.wake"), resolveWakeSource(work), `wake ${i}`);
  }

  test("a Monitor's end, an event, a report: from the transcript", async () => {
    const note = (summary: string, event?: string) =>
      `<task-notification>\n<task-id>b</task-id>\n<summary>${summary}</summary>\n${event !== undefined ? `<event>${event}</event>\n` : ""}</task-notification>`;
    const contents = [
      note('Monitor "probe-mon" stream ended', "EVT-TWO"), note('Monitor "d" script failed (exit 2)'), note('Monitor "d" stopped'), note('Monitor "d" ended without producing output'),
      note('Monitor "d" ended without producing output (exit 0)'), note('Monitor "tail "prod" log" stream ended', "done"), note('Monitor event: "batch 4 results"', "[new] v133 ok"),
      note('Agent "Verify v131" finished'), note('Monitor event:\n "x"', "  "), note("", "e"), note('Monitor event: "long"', "è".repeat(2_100)), "plain <summary>x</summary>",
    ];
    const at = Date.now();
    for (const [i, content] of contents.entries()) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      appendFileSync(transcript(id), `${JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), message: { role: "user", content } })}\n`);
      await wake([{ event: init({ cwd: CWD, session_id: id }), now: at - 6_000, unattended: true }, { event: { type: "result" }, now: at - 5_000, unattended: true }]);
    }
  });

  test("a long tail is cut at a line; unreadable lines and other types are skipped", async () => {
    const at = Date.now();
    const id = "11111111-0000-4000-8000-000000000001";
    const line = (label: string, extra: object = {}) =>
      JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), message: { content: `<task-notification><summary>${label}</summary></task-notification>` }, ...extra });
    writeFileSync(transcript(id), [
      line("before the tail"), JSON.stringify({ type: "x", pad: "p".repeat(300_000) }), line("one"), '{"type":"user" task-notification broken', line("attachment", { type: "assistant", nested: { type: "user" } }),
      line("old", { timestamp: "2000-01-01T00:00:00.000Z" }), line("no time", { timestamp: 4 }), line("two"),
    ].join("\n"));
    await wake([{ event: init({ cwd: CWD, session_id: id }), now: at, unattended: true }]);
  });

  test("the recorded transcripts", async () => {
    for (const [i, name] of ["claude-cli-2.1.285-monitor-wakes.transcript.jsonl", "claude-cli-2.1.292-absorbed-task-notification.transcript.jsonl"].entries()) {
      const id = `22222222-0000-4000-8000-00000000000${i}`;
      copyFileSync(join(REPO, "tests/fixtures", name), transcript(id));
      const times = ndjson(name).map((e: any) => Date.parse(e.timestamp)).filter(Number.isFinite);
      for (const t of [times[0]!, times[Math.floor(times.length / 2)]!, times.at(-1)!]) {
        await wake([{ event: init({ cwd: CWD, session_id: id }), now: t, unattended: true }, { event: { type: "result" }, now: t, unattended: true }]);
      }
    }
  });

  test("with no transcript line, the stdout report", async () => {
    const t = 1_000_000;
    const steps = [
      use("toolu_p", "Monitor"), snapshot([task("b", "probe-mon")]), started("b", "toolu_p", { description: "probe-mon" }), snapshot([]),
      notification("b", { summary: 'Monitor "probe-mon" stream ended' }),
    ].map((event) => ({ event, now: t, unattended: false }));
    await wake(steps);
    await wake([...steps, { event: { type: "result" }, now: t + 5_000, unattended: false }]);
    for (const summary of ['Monitor "a" stream ended', 'Monitor "a" stream ended\n', "x", 'Monitor "a" script failed (exit -3)']) {
      same(await rust("monitorEnd", { summary }), readMonitorEnd(summary), summary);
    }
  });
});

// ---------------------------------------------------------------- session plumbing

describe("session plumbing", () => {
  const NOW = "2026-09-28T00:00:00.000Z";
  const seed = (id: string, extra: Record<string, unknown> = {}) => {
    const row = { id, name: id, slug: id, session_key: `topic:${id}`, created_at: NOW, updated_at: NOW, ...extra };
    getDatabase()
      .prepare(`INSERT INTO topics (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`)
      .run(...(Object.values(row) as string[]));
  };
  const rows = () => getDatabase().prepare("SELECT session_key, claude_session_id FROM claude_code_sessions ORDER BY session_key").all();

  beforeAll(async () => {
    await rust("db.open", { path: getDatabase().filename });
  });

  test("the persisted session id is shared by both sides", async () => {
    seed("s1");
    seed("s2");
    const made = await rust("db.getOrCreate", { key: "topic:s1" });
    expect(made.isNew).toBe(true);
    expect(made.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    same(await rust("db.getOrCreate", { key: "topic:s1" }), { id: made.id, isNew: false });
    same(session.getOrCreateClaudeSessionId("topic:s1"), { id: made.id, isNew: false });
    const fromBun = session.getOrCreateClaudeSessionId("topic:s2");
    same(await rust("db.getOrCreate", { key: "topic:s2" }), { id: fromBun.id, isNew: false });
    same(await rust("db.peek", { key: "topic:s2" }), session.peekClaudeSessionId("topic:s2"));
    await rust("db.forget", { key: "topic:s2" });
    same(await rust("db.peek", { key: "topic:s2" }), session.peekClaudeSessionId("topic:s2"));
    expect(rows().map((r: any) => r.session_key)).toEqual(["topic:s1"]);
    // A key with no topic is refused by the foreign key, on both sides.
    expect(() => session.getOrCreateClaudeSessionId("topic:nobody")).toThrow();
    const db = getDatabase();
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  });

  test("the plan of a start: new, resumed, forked", async () => {
    const strip = (p: any) => ({ ...p, claudeSessionId: "?", forkFrom: p.forkFrom });
    for (const id of ["p1", "p2", "fork"]) seed(id);
    const add = (id: string) => getDatabase().prepare("INSERT INTO messages (id, session_key, role, content, timestamp) VALUES (?, ?, 'user', 'x', ?)").run(id, "topic:p1", NOW);
    const addP2 = (id: string) => getDatabase().prepare("INSERT INTO messages (id, session_key, role, content, timestamp) VALUES (?, ?, 'user', 'x', ?)").run(id, "topic:p2", NOW);
    add("m1"); add("m2"); addP2("m3"); addP2("m4");
    same(strip(await rust("db.plan", { key: "topic:p1", workspace: root })), strip(session.planClaudeSessionStart("topic:p2", root)));
    same(await rust("db.plan", { key: "topic:p1", workspace: root }), session.planClaudeSessionStart("topic:p1", root));
    const { id } = session.getOrCreateClaudeSessionId("topic:fork");
    insertChatFork(getDatabase(), {
      sessionKey: "topic:fork", parentTopicId: "p1", parentName: "p1", forkPointMessageId: "m1", runtime: "claude-cli",
      parentRef: "parent-session", parentAt: "uuid-at", branchRef: id, createdAt: NOW,
    });
    const planned = await rust("db.plan", { key: "topic:fork", workspace: root });
    same(planned, session.planClaudeSessionStart("topic:fork", root));
    expect(planned.forkFrom).toEqual({ sessionId: "parent-session", atUuid: "uuid-at" });
  });

  test("the topic's spawn choices", async () => {
    seed("o1", { effort: "high", model: "claude-opus-5[1m]", provider: "claude-code", mcp_policy: "bridge-only", autonomy_level: "yolo", project_path: "/w" });
    seed("o2", { model: "gpt-x", provider: "openai" });
    seed("o3", { model: "bad model!" });
    seed("o4", { model: "m".repeat(65), provider: "claude-code-team" });
    for (const id of ["att1", "att2"]) seed(id);
    const db = getDatabase();
    db.prepare("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, assigned_topic_id) VALUES ('k1', 'p1', 'fan-out', 'in_progress', ?, ?, 'att1')").run(NOW, NOW);
    db.prepare("INSERT INTO task_attempts (id, task_id, idx, topic_id, created_at) VALUES ('a1', 'k1', 1, 'att1', ?), ('a2', 'k1', 2, 'att2', ?)").run(NOW, NOW);
    for (const id of ["o1", "o2", "o3", "o4", "att1", "att2", "missing"]) {
      same(await rust("db.overrides", { key: `topic:${id}` }), session.getTopicSpawnOverridesForSession(`topic:${id}`), id);
    }
  });

  test("base URL and config path", async () => {
    same(await rust("baseUrl", { root: REPO }), session.topicsAppBaseUrl());
    for (const key of ["topic:abc", "a/b\\c d.e_f-g", "é😀:x", ""]) same(await rust("mcp.path", { key }), session.mcpConfigPathForSession(key), key);
  });

  test("the MCP config file, byte for byte", async () => {
    writeFileSync(join(root, "claude.json"), JSON.stringify({
      mcpServers: {
        search: { type: "http", url: "https://example.com/mcp", headers: {}, weight: 1.0, big: 1e21, list: [] },
        local: { command: "node", args: ["x.js", "è \u2028 \u0007"], env: { TOKEN: "t", 2: "b", 1: "a" } },
        cold: { command: "npx", args: ["-y", "pkg"] }, topics: { command: "no" }, "chrome-devtools": {},
      },
    }));
    const key = "topic:mcp one";
    const path = session.mcpConfigPathForSession(key);
    const cases = [{}, { policy: "bridge-only" }, { policy: "inherit" }, { global: true }];
    for (const c of cases) {
      rmSync(path, { force: true });
      const bun = session.writeMcpConfigForSession(key, { mcpPolicy: c.policy, ...(c.global ? { profile: "global-orchestrator" as const } : {}) });
      const expected = readFileSync(path, "utf8");
      const token = readFileSync(sessionTokenPath(topicsHome(), key), "utf8");
      rmSync(path);
      writeFileSync(path, "stale", { mode: 0o644 });
      same(await rust("mcp.write", { key, root: REPO, ...c }), bun, JSON.stringify(c));
      expect(readFileSync(path, "utf8")).toBe(expected);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(sessionTokenPath(topicsHome(), key), "utf8")).toBe(token);
    }
    same(await rust("mcp.spec", { key, profile: "dispatch", root: REPO }), session.topicsMcpBridgeSpec(key, "dispatch"));
    await rust("mcp.cleanup", { key });
    expect(existsSync(path)).toBe(false);
    await rust("mcp.cleanup", { key });
  });
});
