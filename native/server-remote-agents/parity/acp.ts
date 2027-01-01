/**
 * The ACP provider in Rust held to what Bun's did on the same operations and the
 * same local agents: the events of every turn in their order, the answers, the
 * log lines, and what the agent received on its stdin. Bun's answers are in
 * `acp.cases.json`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onLines, type Script, type Step } from "./acp-agent";
import { recordedCases } from "../../recorded";
import { migratedDatabase } from "../../chat-schema";

/* eslint-disable @typescript-eslint/no-explicit-any -- loose JSON on purpose: the two sides are compared as they are */
type Json = any;

const WINDOWS = process.platform === "win32";
const RUST = process.env.TOPICS_ACP_DRIVER ?? join(import.meta.dir, "../target/release", WINDOWS ? "acp_driver.exe" : "acp_driver");
const FIXTURE = join(import.meta.dir, "fake-agent.fixture.ts");
const SCRIPTED = join(import.meta.dir, "acp-agent.ts");

const root = realpathSync(mkdtempSync(join(tmpdir(), "acp-parity-")));
const home = join(root, "home");
const work = join(root, "work");
const other = join(root, "other");
const log = join(root, "agent.log");
const cases = recordedCases(join(import.meta.dir, "acp.ts"), { root, here: import.meta.dir, bunPath: process.execPath, bunVersion: Bun.version, shPath: Bun.which("sh") ?? "/bin/sh" });
/** What Bun answered. */
const bunSaid = <T>(key: string): T => cases.take<T>(key.length <= 120 ? key : `${key.slice(0, 40)} #${Bun.hash(key).toString(36)}`);

/** Rust strings cannot hold half a surrogate pair: it is U+FFFD there, and in Bun as soon as it leaves the process. */
const wellFormed = (value: Json): Json => typeof value === "string" ? value.toWellFormed()
  : Array.isArray(value) ? value.map(wellFormed)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, wellFormed(v)])) : value;

class Side {
  readonly child: ChildProcess;
  private nextId = 0;
  private readonly waiting = new Map<number, (reply: Json) => void>();
  events: Record<string, Json[]> = {};
  warns: string[] = [];
  private changed: Array<() => void> = [];

  constructor(command: string, args: string[]) {
    // The agent's environment is compared name by name: the server gets a known one, not the machine's.
    // On Windows a process cannot start without a few variables of the system, so there it keeps its own.
    const known = WINDOWS ? process.env : {
      PATH: process.env.PATH, TMPDIR: root, SHELL: "/bin/sh", TERM: "dumb", NODE_ENV: "test",
      HTTPS_PROXY: "http://127.0.0.1:9", https_proxy: "http://127.0.0.1:9", NO_PROXY: "localhost", no_proxy: "localhost",
    };
    const env = { ...known, HOME: home, ACP_PARITY_DATA: join(root, "data"), SECRET_OF_THE_SERVER: "x", GEMINI_API_KEY: "key", TZ: "" };
    this.child = spawn(command, args, { env, stdio: ["pipe", "pipe", "inherit"] });
    onLines(this.child.stdout!, (line) => {
      const message = wellFormed(JSON.parse(line));
      if ("event" in message) (this.events[message.turn] ??= []).push(message.event);
      else if ("warn" in message) this.warns.push(message.warn);
      else {
        this.waiting.get(message.id)?.("err" in message ? { err: message.err } : message.ok ?? null);
        this.waiting.delete(message.id);
      }
      for (const wake of this.changed.splice(0)) wake();
    });
  }

  op(op: string, rest: Json = {}): Promise<Json> {
    const id = ++this.nextId;
    return new Promise((done) => {
      this.waiting.set(id, done);
      this.child.stdin!.write(`${JSON.stringify({ id, op, ...rest })}\n`);
    });
  }

  async until(what: string, ready: () => boolean): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (!ready()) {
      if (Date.now() > deadline) throw new Error(`${what} never happened; events ${JSON.stringify(this.events)}`);
      await Promise.race([new Promise<void>((done) => this.changed.push(done)), Bun.sleep(20)]);
    }
  }

  fresh() { this.events = {}; this.warns = []; }
  send(turn: string, key: string, text: string, model?: string) { return this.op("send", { turn, key, text, model }); }
  /** The agent has begun to answer this turn. */
  begun(turn: string) { return this.until(`first event of ${turn}`, () => (this.events[turn]?.length ?? 0) > 0); }
  /** The agent has received so many of this message. */
  received(method: string, times = 1) {
    return this.until(`${times} ${method}`, () => wire().filter((m) => m.method === method).length >= times);
  }
}

function wire(): Json[] {
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

let rust: Side;

beforeAll(() => {
  for (const dir of [home, work, other]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, "agent.cmd"), "@echo off\r\n");
  writeFileSync(join(root, "plain"), "x");
  writeFileSync(join(root, "hangs"), "#!/bin/sh\nexec sleep 20\n");
  chmodSync(join(root, "hangs"), 0o755);
  if (!existsSync(RUST)) throw new Error(`no driver at ${RUST}: cargo build --release --manifest-path native/server-remote-agents/Cargo.toml`);
  rust = new Side(RUST, []);
});

afterAll(async () => {
  const ended = new Promise((done) => { rust.child.once("exit", done); rust.child.stdin!.end(); });
  await Promise.race([ended, Bun.sleep(3_000)]);
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const LIMITS = { killGrace: 500 };
let scenario = 0;

/** Plays a scenario and compares all that came out with what came out of Bun. */
function same(name: string, config: Json, play: (side: Side, chat: string) => Promise<Json>, expected?: (seen: Json) => void) {
  const { limits, ...agent } = config;
  const chat = `topic:${++scenario}`;
  test(name, async () => {
    rmSync(log, { force: true });
    rust.fresh();
    const spec = { name: `agent-${chat}`, command: process.execPath, args: [], defaultWorkspace: work, ...agent };
    await rust.op("new", { config: spec, limits: { ...LIMITS, ...limits } });
    await rust.op("start");
    const result = await play(rust, chat);
    const state = await rust.op("state", { key: chat });
    const remembered = await rust.op("remembered", { name: spec.name, key: chat });
    const wrote = wire();
    await rust.op("stop");
    const stopped = await rust.op("state", { key: chat });
    const theirs = bunSaid(`scenario ${name}`);
    expected?.(theirs);
    expect(wellFormed({ result, state, remembered, wire: wrote, stopped, events: rust.events, warns: rust.warns })).toEqual(theirs);
  }, 30_000);
}

const friendly = (env: Record<string, string> = {}, rest: Json = {}) => ({ args: [FIXTURE], env, ...rest });
const scripted = (script: Script, rest: Json = {}) => ({ args: [SCRIPTED], env: { ACP_SCRIPT: JSON.stringify(script), ACP_LOG: log }, ...rest });
const update = (payload: Json) => ({ method: "session/update", params: { sessionId: "$sid", update: payload } });
const says = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const over = { id: "$id", result: { stopReason: "end_turn" } };
const prompt = (...steps: Step[]): Script => ({ "session/prompt": [steps] });
const types = (events: Json[]) => events.map((e) => e.type);

describe("ACP: a turn", () => {
  for (const text of ["hello", "THINK", "TOOL", "USAGE", "PERM", "REFUSE", "SELFCANCEL", "THINK TOOL USAGE PERM and text", "", "è 🎉 \u0000 \"\\\n"]) {
    same(`the fixture agent, prompt ${JSON.stringify(text)}`, friendly(), (s, chat) => s.send("a", chat, text),
      (seen) => expect(["done", "aborted"]).toContain(seen.events.a.at(-1).type));
  }

  same("every kind of update, in the order it was written", scripted(prompt({ send: [
    update({ sessionUpdate: "plan", entries: [{ content: " one ", status: "in_progress" }, { content: "", status: "x" }, { content: "two", status: "?" }, null, { content: 1e21 }] }),
    update({ sessionUpdate: "tool_call", toolCallId: "t", title: "Read", kind: "read", rawInput: { b: 1, "2": "x", "1": 1.50 }, locations: [{ path: "/a", line: 3 }] }),
    says("before "),
    update({ sessionUpdate: "tool_call_update", toolCallId: "t", rawInput: { b: 2 }, content: [{ type: "content", content: { type: "text", text: "half" } }] }),
    update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "failed", rawOutput: { "10": 1, a: [1e21, 0.000001, 1e-7, -0, 12345678901234567890, true, null, "\u0007é"], "9": {} } }),
    update({ sessionUpdate: "tool_call_update", toolCallId: "never-announced", status: "completed", content: [{ type: "diff", path: "/a", oldText: "x", newText: "y" }, { type: "terminal", terminalId: "9" }] }),
    says("after"),
    update({ sessionUpdate: "plan", entries: [] }),
    update({ sessionUpdate: "usage_update", used: 10, size: 0 }),
    update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo" } }),
    { method: "session/update", params: { sessionId: "somebody-else", update: { sessionUpdate: "agent_message_chunk", content: { text: "no" } } } },
    { method: "session/update", params: [] },
    { method: "something/new" },
    over,
  ] })), (s, chat) => s.send("a", chat, "go"), (seen) => expect(types(seen.events.a)).toEqual(
    ["plan", "toolStart", "textDelta", "toolArgsUpdate", "toolUpdate", "toolResult", "toolStart", "toolResult", "textDelta", "plan", "contextSize", "done"]));

  const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "è🎉" } } } })}\n`);
  same("noise, a character cut in two, a lone surrogate, a broken line", scripted(prompt(
    { send: ["Warning: noise", "   ", "[1,2]", "42", "null", "{\"id\":999,\"result\":{}}", "{\"id\":\"x\"}", `${"y".repeat(300)}é`] },
    { base64: bytes.subarray(0, bytes.indexOf("🎉") + 2).toString("base64") }, { sleep: 60 }, { base64: bytes.subarray(bytes.indexOf("🎉") + 2).toString("base64") },
    { send: ["{\"method\":\"session/update\",\"params\":{\"sessionId\":\"sess-1\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"text\":\"cut \\ud83d and \\\\ud83d\"}}}}", over] },
  )), (s, chat) => s.send("a", chat, "go"), (seen) => expect(seen.events.a[0].text).toBe("è🎉"));

  same("the answer and an update in one write: the update comes first", scripted(prompt({ send: [over, says("late")] })),
    (s, chat) => s.send("a", chat, "go"), (seen) => expect(types(seen.events.a)).toEqual(["textDelta", "done"]));
  same("an update written after the answer: it still reaches the turn", scripted(prompt({ send: [over] }, { sleep: 80 }, { send: [says("late")] })),
    async (s, chat) => { await s.send("a", chat, "go"); await s.until("the tail", () => s.events.a!.length === 2); }, (seen) => expect(types(seen.events.a)).toEqual(["done", "textDelta"]));

  const ask = (options: unknown) => ({ id: 77, method: "session/request_permission", params: { sessionId: "$sid", options } });
  same("permissions: the widest offered, else the first, else cancelled; an unknown request is refused", scripted(prompt({ send: [
    ask([{ optionId: "n", kind: "reject_once" }, { optionId: "o", kind: "allow_once" }, { optionId: "w", kind: "allow_always" }]),
    ask([{ optionId: "n", kind: "reject_once" }, { optionId: "o", kind: "allow_once" }]), ask([{ optionId: "n", kind: "x" }]),
    ask([]), ask("none"), ask([null]), ask([{ optionId: 3, kind: "allow_always" }]),
    { id: "text-id", method: "fs/read_text_file", params: { path: "/a" } },
  ] }, { sleep: 80 }, { send: [over] })), (s, chat) => s.send("a", chat, "go"),
  (seen) => expect(seen.wire.filter((m: Json) => "result" in m || "error" in m)).toHaveLength(8));

  same("what the agent prints on stderr goes to the log, cut short", scripted(prompt({ stderr: `  ${"é".repeat(600)}\n` }, { sleep: 60 }, { send: [over] })),
    (s, chat) => s.send("a", chat, "go"), (seen) => expect(seen.warns[0].length).toBeGreaterThan(500));
});

describe("ACP: failures", () => {
  const fails = (error: Json) => prompt({ send: [says("part"), { id: "$id", error }] });
  for (const error of [{ code: -32000, message: "no credit" }, { code: "x" }, { message: "" }, [], { message: "wall-clock reached" }, { message: "ABORTED" }, { message: "SESSION_RESET" }, { message: "PROCESS_DIED_like" }]) {
    same(`the agent answers ${JSON.stringify(error)}`, scripted(fails(error)), (s, chat) => s.send("a", chat, "go"));
  }
  same("an answer with no result, and with an unknown reason", scripted({ "session/prompt": [[{ send: [{ id: "$id" }] }], [{ send: [{ id: "$id", result: { stopReason: "bored" } }] }], [{ send: [{ id: "$id", result: "text" }] }]] }),
    async (s, chat) => { for (const turn of ["a", "b", "c"]) await s.send(turn, chat, "go"); });

  same("dies in the middle of a turn, and the next turn starts a new process", friendly(), async (s, chat) => {
    await s.send("a", chat, "CRASH");
    const dead = await s.op("state", { key: chat });
    await s.send("b", chat, "hello");
    return dead;
  }, (seen) => { expect(seen.events.a).toEqual([{ type: "error", error: "PROCESS_DIED_1" }]); expect(seen.events.b.at(-1).type).toBe("done"); });
  same("last words before dying are heard", scripted(prompt({ send: [says("goodbye")] }, { exit: 300 })), (s, chat) => s.send("a", chat, "go"),
    (seen) => expect(seen.events.a.map((e: Json) => e.text ?? e.error)).toEqual(["goodbye", "PROCESS_DIED_44"]));
  if (!WINDOWS) {
    for (const signal of ["SIGKILL", "SIGSEGV", "SIGTERM"] as const) {
      same(`killed by ${signal}`, scripted(prompt({ signal })), (s, chat) => s.send("a", chat, "go"), (seen) => expect(seen.events.a[0].error).toBe(`PROCESS_DIED_${signal}`));
    }
  }

  same("stop during a turn: the turn fails, the next one starts again", friendly(), async (s, chat) => {
    const turn = s.send("a", chat, "SLOW");
    await s.begun("a");
    await s.op("stop");
    await turn;
    const stopped = await s.op("state", { key: chat });
    await s.send("b", chat, "hello");
    return stopped;
  }, (seen) => expect(seen.events.a.at(-1)).toEqual({ type: "error", error: "ACP_PROVIDER_STOPPED" }));

  for (const command of ["no-such-agent-anywhere", "/no/such/agent", ""]) {
    same(`no executable: ${JSON.stringify(command)}`, { command }, async (s, chat) => {
      await s.op("start");
      return [await s.send("a", chat, "go"), await s.op("diagnose"), await s.op("complete", { messages: [] })];
    }, (seen) => { expect(seen.events.a[0].error).toContain("ACP_BINARY_NOT_FOUND"); expect(seen.warns).toHaveLength(1); });
  }
  same("the executable is a folder", { command: `${root}/work`.replaceAll("\\", "/") }, (s, chat) => s.send("a", chat, "go"), (seen) => expect(seen.events.a[0].error).toContain("PROCESS_DIED_E"));
  same("the workspace is gone", friendly({}, { defaultWorkspace: join(root, "gone") }), (s, chat) => s.send("a", chat, "go"), (seen) => expect(seen.events.a[0].error).toContain("PROCESS_DIED_ENOENT"));
  if (WINDOWS) {
    same("a batch file by its path", { command: join(root, "agent.cmd") }, async (s, chat) => {
      return [await s.send("a", chat, "go"), await s.op("diagnose")];
    }, (seen) => expect(seen.events.a[0].error).toContain("EINVAL"));
  } else {
    same("the file cannot be executed", { command: join(root, "plain") }, (s, chat) => s.send("a", chat, "go"), (seen) => expect(seen.events.a[0].error).toContain("PROCESS_DIED_EACCES"));
  }

  const broken: Record<string, Script> = {
    "the handshake is refused: the next turn goes on without one": { initialize: [[{ send: [{ id: "$id", error: { code: 1, message: "not today" } }] }]] },
    "no session id": { "session/new": [[{ send: [{ id: "$id", result: { sessionId: 3 } }] }]] },
    "an empty answer to session/new": { "session/new": [[{ send: [{ id: "$id", result: null }] }]] },
    "session/new refused": { "session/new": [[{ send: [{ id: "$id", error: { message: "log in first" } }] }]] },
    "dies during the handshake": { initialize: [[{ exit: 3 }]] },
  };
  for (const [name, script] of Object.entries(broken)) {
    same(name, scripted(script), async (s, chat) => { await s.send("a", chat, "go"); await s.send("b", chat, "again"); return s.op("diagnose"); },
      (seen) => expect(seen.events.a[0].type).toBe("error"));
  }
});

describe("ACP: protocol version", () => {
  for (const version of ["2", "2.5", "1e21", "1", "0", "nonsense"]) {
    same(`the agent answers ${version}`, friendly({ FAKE_ACP_PROTOCOL_VERSION: version }), async (s, chat) => {
      await s.send("a", chat, "hello");
      const before = await s.op("state", { key: chat });
      await s.send("b", chat, "again");
      const diagnosis = await s.op("diagnose");
      await s.op("start");
      return [before, diagnosis, await s.op("state", { key: chat })];
    }, (seen) => expect(seen.events.a.at(-1).type).toBe(Number(version) > 1 ? "error" : "done"));
  }
});

describe("ACP: sessions", () => {
  same("two turns share one session, another chat has its own", friendly(), async (s, chat) => {
    await s.send("a", chat, "one"); await s.send("b", chat, "two"); await s.send("c", `${chat}-other`, "three");
  });
  same("after a restart the remembered session is loaded", friendly(), async (s, chat) => {
    await s.send("a", chat, "one"); await s.op("stop"); await s.op("start"); await s.send("b", chat, "two");
  }, (seen) => expect(seen.events.b[0].text).toContain("/loaded]"));
  same("an agent that cannot load sessions opens a new one", scripted({ initialize: [[{ send: [{ id: "$id", result: { protocolVersion: 1, capabilities: {} } }] }]] }), async (s, chat) => {
    await s.op("remember", { name: `agent-${chat}`, key: chat, session: "sess-9", cwd: work }); await s.send("a", chat, "one");
  }, (seen) => expect(seen.wire.map((m: Json) => m.method)).not.toContain("session/load"));
  same("the draft of v2 says it can load in another place", scripted({ initialize: [[{ send: [{ id: "$id", result: { capabilities: { session: { load: null } } } }] }]] }), async (s, chat) => {
    await s.op("remember", { name: `agent-${chat}`, key: chat, session: "sess-9", cwd: null }); await s.send("a", chat, "one");
  }, (seen) => expect(seen.wire.map((m: Json) => m.method)).toContain("session/load"));
  same("a remembered session the agent does not know is replaced", friendly(), async (s, chat) => {
    await s.op("remember", { name: `agent-${chat}`, key: chat, session: "gone", cwd: work }); await s.send("a", chat, "one");
  }, (seen) => { expect(seen.events.a[0].text).toContain("/new]"); expect(seen.warns).toHaveLength(1); });
  same("a session born in another folder is not reused", friendly(), async (s, chat) => {
    await s.op("remember", { name: `agent-${chat}`, key: chat, session: "sess-9", cwd: other }); await s.send("a", chat, "one");
  }, (seen) => expect(seen.remembered.cwd).toBe(work));
  same("the folder of the topic wins over the default", scripted({}), async (s, chat) => {
    await s.op("topic", { key: chat, workspace: other }); await s.send("a", chat, "one");
  }, (seen) => expect(seen.remembered.cwd).toBe(other));
  same("no default folder: the home", scripted(prompt({ logEnv: true }, { send: [over] }), { defaultWorkspace: undefined }), (s, chat) => s.send("a", chat, "one"),
    (seen) => { const { env, cwd } = seen.wire.find((m: Json) => m.env); expect(cwd).toBe(home); expect(env).toContain("GEMINI_API_KEY"); expect(env).not.toContain("SECRET_OF_THE_SERVER"); });
  same("the prompt still running when the chat is cleared is cancelled", friendly(), async (s, chat) => {
    const turn = s.send("a", chat, "SLOW"); await s.begun("a"); await s.op("reset", { key: chat }); await turn;
    const forgotten = await s.op("remembered", { name: `agent-${chat}`, key: chat });
    await s.send("b", chat, "hello"); return forgotten;
  }, (seen) => { expect(seen.result).toBeNull(); expect(seen.events.a.at(-1).message.turnEnd).toEqual({ end: "cancelled", cause: "user" }); });
  same("clearing a chat never seen", friendly(), (s, chat) => s.op("reset", { key: chat }));
  same("a chat that arrives during the handshake does not wait for it, nor load its session", scripted({ initialize: [[{ sleep: 150 }, { send: [{ id: "$id", result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }] }]] }), async (s, chat) => {
    await s.op("remember", { name: `agent-${chat}`, key: chat, session: "sess-9", cwd: work });
    const first = s.send("a", `${chat}-first`, "one"); await s.received("initialize"); await s.send("b", chat, "two"); await first;
  }, (seen) => expect(seen.wire.map((m: Json) => m.method)).not.toContain("session/load"));
  same("two prompts of one new chat sent together open two sessions, and the last one born is kept", scripted({
    initialize: [[{ sleep: 100 }, { send: [{ id: "$id", result: { protocolVersion: 1 } }] }]],
    "session/new": [[{ sleep: 200 }, { send: [{ id: "$id", result: { sessionId: "$new" } }] }]],
    "session/prompt": [[{ sleep: 200 }, { send: [says("hi"), over] }]],
  }), async (s, chat) => {
    await Promise.all([s.send("a", chat, "one"), s.send("b", chat, "two")]);
  }, (seen) => expect(seen.wire.filter((m: Json) => m.method === "session/new")).toHaveLength(2));
});

describe("ACP: stop and queue", () => {
  for (const reason of ["user", "watchdog", "server-shutdown"]) {
    same(`abort by ${reason}`, friendly(), async (s, chat) => {
      const turn = s.send("a", chat, "SLOW"); await s.begun("a");
      const busy = await s.op("state", { key: chat }); await s.op("abort", { key: chat, reason }); await turn; return busy;
    }, (seen) => { expect(seen.result.pending).toBe(true); expect(seen.events.a.at(-1).message.turnEnd.cause).toBe(reason); });
  }
  same("abort of a chat never seen", friendly(), (s, chat) => s.op("abort", { key: chat, reason: "user" }));
  same("a prompt sent after a stop waits for the tail of the first", friendly(), async (s, chat) => {
    const first = s.send("a", chat, "SLOW LINGER"); await s.begun("a"); await s.op("abort", { key: chat, reason: "user" }); await s.send("b", chat, "next"); await first;
  }, (seen) => { expect(JSON.stringify(seen.events.b)).not.toContain("tail"); expect(JSON.stringify(seen.events.a)).toContain("tail"); });
  same("a prompt sent over a running one supersedes it", friendly(), async (s, chat) => {
    const first = s.send("a", chat, "SLOW"); await s.begun("a"); await s.send("b", chat, "next"); await first;
  }, (seen) => expect(seen.events.a.at(-1).message.turnEnd.cause).toBe("superseded"));
  for (const op of ["abort", "reset"]) {
    same(`a queued prompt dropped by ${op} is never sent`, friendly(), async (s, chat) => {
      const first = s.send("a", chat, "SLOW LINGER"); await s.begun("a"); const queued = s.send("b", chat, "never");
      await s.op(op, { key: chat, reason: "user" }); const receipt = await queued; await first; return receipt;
    }, (seen) => { expect(seen.result).toEqual({ notSent: true }); expect(seen.events.b).toBeUndefined(); });
  }
  same("two queued prompts: a stop drops only the last", friendly(), async (s, chat) => {
    const first = s.send("a", chat, "SLOW LINGER"); await s.begun("a");
    const queued = [s.send("b", chat, "second"), s.send("c", chat, "third")];
    await s.op("abort", { key: chat, reason: "user" }); const receipts = await Promise.all(queued); await first; return receipts;
  }, (seen) => expect(seen.result).toEqual([{}, { notSent: true }]));
  const silent = { "session/prompt": [[{ send: [says("begun")] }], [{ send: [says("second"), over] }]] } satisfies Script;
  same("a turn past its cap fails, and the agent is told to stop", scripted({ ...silent, "session/cancel": [[{ send: [says("tail"), { id: "$prompt", result: { stopReason: "cancelled" } }] }]] }, { limits: { prompt: 400 } }), async (s, chat) => {
    await s.send("a", chat, "go"); await s.received("session/cancel"); await s.send("b", chat, "again");
  }, (seen) => { expect(seen.events.a.at(-1).error).toBe("ACP_PROMPT_TIMEOUT"); expect(JSON.stringify(seen.events)).not.toContain("tail"); });
  same("an agent deaf to the cancel does not hold the next prompt for ever", scripted(silent, { limits: { previousPrompt: 300 } }), async (s, chat) => {
    const first = s.send("a", chat, "go"); await s.begun("a"); await s.send("b", chat, "again"); await s.op("stop"); await first;
  }, (seen) => expect(seen.events.b.at(-1).type).toBe("done"));
  same("an agent deaf to the polite kill is killed", scripted({ "session/prompt": [[{ send: [says("begun")] }]] }), async (s, chat) => {
    const turn = s.send("a", chat, "go"); await s.begun("a"); await s.op("stop"); await turn;
  });
});

describe("ACP: model and effort", () => {
  same("applied before the prompt, once, and changed when asked", friendly(), async (s, chat) => {
    for (const [i, model] of ["modello-piccolo", "modello-piccolo", "modello-grosso", undefined, ""].entries()) await s.send(`t${i}`, chat, "QUALEMODELLO", model);
  }, (seen) => { expect(seen.events.t2[0].text).toBe("MODELLO=modello-grosso CAMBI=modello-piccolo,modello-grosso"); expect(seen.state.defaultModel).toBe("modello-grosso"); });
  same("a name outside the catalogue is not asked", friendly(), (s, chat) => s.send("a", chat, "QUALEMODELLO", "nobody"), (seen) => expect(seen.warns).toHaveLength(1));
  same("the agent cannot change model", friendly({ FAKE_ACP_NO_SET_MODEL: "1" }), async (s, chat) => { await s.send("a", chat, "x", "modello-piccolo"); await s.send("b", chat, "x", "modello-grosso"); }, (seen) => expect(seen.warns).toHaveLength(1));
  same("the agent refuses one name", friendly({ FAKE_ACP_MODEL_REJECT: "modello-piccolo" }), async (s, chat) => { await s.send("a", chat, "x", "modello-piccolo"); await s.send("b", chat, "QUALEMODELLO", "modello-grosso"); }, (seen) => expect(seen.warns).toHaveLength(1));
  const many = { configOptions: [{ id: "model", currentValue: "m1", options: ["m1", "m2", "m3", "m4", "m5", "m6", "m7"].map((value) => ({ value })) }] };
  same("a long catalogue is named, not poured out; the model is the one the agent says", scripted({
    "session/new": [[{ send: [{ id: "$id", result: { sessionId: "$new", ...many } }] }]],
    "session/set_model": [[{ send: [{ id: "$id", result: { configOptions: [{ id: "model", currentValue: "alias" }] } }] }]],
  }), async (s, chat) => { await s.send("a", chat, "x", "nobody"); await s.send("b", chat, "x", "m2"); await s.send("c", chat, "x", "m2"); },
  (seen) => expect(seen.wire.filter((m: Json) => m.method === "session/set_model")).toHaveLength(2));
  same("the agent never answers about the model or the effort", scripted({ "session/set_model": [[]], "session/set_reasoning_effort": [[]] }, { limits: { setOption: 200 } }), async (s, chat) => {
    await s.op("topic", { key: chat, effort: "high" }); await s.send("a", chat, "x", "any"); await s.send("b", chat, "x");
  }, (seen) => expect(seen.warns).toHaveLength(2));
  same("the effort of the topic, once", friendly(), async (s, chat) => { await s.op("topic", { key: chat, effort: "  xhigh " }); await s.send("a", chat, "QUALEFFORT"); await s.send("b", chat, "QUALEFFORT"); }, (seen) => expect(seen.events.b[0].text).toBe("EFFORT=xhigh CAMBI=xhigh"));
  same("a blank effort is none", friendly(), async (s, chat) => { await s.op("topic", { key: chat, effort: "  " }); await s.send("a", chat, "QUALEFFORT"); });
  same("the agent cannot change effort", friendly({ FAKE_ACP_NO_SET_EFFORT: "1" }), async (s, chat) => { await s.op("topic", { key: chat, effort: "high" }); await s.send("a", chat, "x"); await s.send("b", chat, "x"); }, (seen) => expect(seen.warns).toHaveLength(1));
  same("a refused effort is not insisted on", friendly({ FAKE_ACP_EFFORT_REJECT: "high" }), async (s, chat) => { await s.op("topic", { key: chat, effort: "high" }); await s.send("a", chat, "x"); await s.send("b", chat, "x"); }, (seen) => expect(seen.warns).toHaveLength(1));
});

describe("ACP: commands, completions, diagnosis", () => {
  const menu = { method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "/model", description: "Pick", input: { hint: "id" } }, { name: "a b" }, null, { name: "models", description: "" }] } } };
  const born = { id: "$id", result: { sessionId: "$new" } };
  const slow: Step[] = [{ sleep: 80 }, { send: [over] }];
  same("commands announced after the session, before any turn listens", scripted({ "session/new": [[{ send: [born] }, { sleep: 40 }, { send: [menu] }]], "session/prompt": [slow] }), async (s, chat) => {
    await s.send("a", chat, "x"); return s.op("commands", { name: `agent-${chat}`, key: chat });
  }, (seen) => expect(seen.result).toEqual([{ name: "model", description: "Pick", argumentHint: "id" }, { name: "models" }]));
  same("commands in the same write as the session are lost", scripted({ "session/new": [[{ send: [born, menu] }]], "session/prompt": [slow] }), async (s, chat) => {
    await s.send("a", chat, "x"); return s.op("commands", { name: `agent-${chat}`, key: chat });
  }, (seen) => expect(seen.result).toBeNull());

  const messages = [{ role: "system", content: "be brief" }, { role: "user", content: "title?" }];
  same("a completion runs on a session of its own", friendly(), async (s, chat) => { await s.send("a", chat, "one"); return [await s.op("complete", { messages, model: "modello-piccolo" }), await s.op("complete", { messages: [] })]; },
    (seen) => expect(seen.result[0].content).toContain("[system] be brief\n\ntitle?"));
  same("a completion past its cap", scripted({ "session/prompt": [[]] }, { limits: { prompt: 200 } }), async (s) => { const out = await s.op("complete", { messages }); await s.received("session/cancel"); return out; }, (seen) => expect(seen.result).toEqual({ err: "ACP_PROMPT_TIMEOUT" }));
  same("a completion that fails, and one with no session", scripted({ "session/new": [[{ send: [born] }], [{ send: [{ id: "$id", result: {} }] }]], "session/prompt": [[{ send: [{ id: "$id", error: { message: "no" } }] }]] }),
    async (s) => [await s.op("complete", { messages }), await s.op("complete", { messages })], (seen) => expect(seen.result).toEqual([{ err: "no" }, { err: "ACP_NO_SESSION_ID" }]));

  same("diagnosis before and after the handshake", friendly(), async (s, chat) => { const before = await s.op("diagnose"); await s.send("a", chat, "x"); return [before, await s.op("diagnose")]; },
    (seen) => expect(seen.result[0].version).toMatch(/^\d+\.\d+\.\d+$/));
  same("jcode alone takes coding tasks", friendly({}, { name: "jcode" }), async (s) => s.op("state", {}), (seen) => expect(seen.result.capabilities).toContain("coding-tasks"));
  if (!WINDOWS) {
    same("an executable found in PATH, silent about its version", { command: "sh" }, (s) => s.op("diagnose"), (seen) => expect(seen.result.binaryPath).toContain("/sh"));
    same("an executable that hangs on --version", { command: join(root, "hangs") }, (s) => s.op("diagnose"), (seen) => expect(seen.result.status).toBe("ready"));
  }
});

describe("ACP: the pure functions", () => {
  const text = { type: "text", text: "x" };
  const option = (rest: Json) => ({ configOptions: [null, { id: "other" }, { id: "model", ...rest }] });
  const pureInputs: Record<string, Json[][]> = {
    translateSessionUpdate: [[[null, 3, [], {}, { sessionUpdate: 4 }, { sessionUpdate: "future", content: text }]],
      [["agent_message_chunk", "agent_thought_chunk", "user_message_chunk"].flatMap((sessionUpdate) => [undefined, null, "s", text, [text], { text: "" }, { text: 3 }, { type: "image" }].map((content) => ({ sessionUpdate, content })))],
      [[{ kind: "read" }, { title: "  " }, { title: " T ", kind: "k" }, { rawInput: [] }, { rawInput: { kind: null, locations: 1 }, kind: "k", locations: [1] }, { locations: [] }, { kind: "" }, { toolCallId: "" }, { toolCallId: 3 },
        { status: "pending", rawOutput: "o" }, { status: "completed" }, { status: "failed", rawOutput: 3 }, { status: "completed", rawOutput: [1, { a: 1.5 }] }, { status: "x", content: "s" }]
        .flatMap((rest, i) => [{ sessionUpdate: "tool_call", toolCallId: `t${i}`, ...rest }, { sessionUpdate: "tool_call_update", toolCallId: `t${i}`, ...rest }])],
      [[{ type: "diff" }, { type: "diff", path: "p", newText: "n" }, { type: "terminal" }, { type: "terminal", terminalId: "" }, { type: "content", content: null, text: "own" }, { type: "content", content: "s" }, text, null, 4, [text]]
        .map((item, i) => ({ sessionUpdate: "tool_call", toolCallId: `c${i}`, status: "completed", content: [item, text] }))],
      [[{}, { used: -1 }, { used: "3" }, { used: 0 }, { used: 1.5, size: 1e20 }, { used: 3, size: -1 }, { size: 3 }].map((rest) => ({ sessionUpdate: "usage_update", ...rest }))],
      [[{}, { entries: "x" }, { entries: [] }, { entries: [null, 3, { content: { a: 1 } }, { content: [1, [2, null], "z"] }, { content: true, status: "completed" }, { content: "\ufeff\u00a0a\u0085 ", status: "in_progress" }] }].map((rest) => ({ sessionUpdate: "plan", ...rest }))],
      [[{}, { availableCommands: [] }, { availableCommands: [{ name: "//a" }, { name: "/" }, { name: "-a" }, { name: "1a:b-c_d", input: "x" }, { name: "è" }, { name: "ok\n" }, { name: "z", input: { hint: 3 }, description: 4 }] }].map((rest) => ({ sessionUpdate: "available_commands_update", ...rest }))]],
    contentText: [null, "s", {}, text, { text: "", resource: { text: "r" } }, { resource: { text: "", uri: "u" } }, { resource: "s" }, { type: "resource_link", uri: "u" }, { type: "link", uri: "u" }, { type: "resource_link", uri: 3 }].map((a) => [a]),
    parseAcpAgentsEnv: [null, "", "  ", "{", "null", "3", "[]", '{"command":"a"}', '[{"command":" /x/goose ","args":[1,"a"],"env":{"A":"1","B":2}},{"command":"a/"},{"command":""},{"name":"n"},[],{"name":" ","command":"b","env":{"A":1}},{"name":"é","command":"c","args":"x","env":[]}]'].map((a) => [a]),
    mergeAcpAgents: [null, "[", '[{"name":"gemini","command":"/opt/g"},{"command":"goose"},{"name":"goose","command":"g2"}]'].map((a) => [a]),
    parseModelOptions: [null, {}, { configOptions: {} }, option({}), option({ options: [] }), option({ options: [null, "a", { value: "" }, { value: 3 }] }), option({ options: [{ value: "a" }, { name: "b" }, { value: "c" }] })].map((a) => [a]),
    currentModelFrom: [null, {}, { configOptions: "x" }, option({}), option({ currentValue: "" }), option({ currentValue: 3 }), option({ currentValue: "m" })].map((a) => [a]),
    modelIsKnown: [["a", []], ["a", null], ["a", ["a"]], ["a", ["b"]]],
    findOption: [[[], "k"], [[null, 3, { kind: "x" }, { kind: "k", n: 1 }, { kind: "k", n: 2 }], "k"], [[{ kind: "x" }], "k"]],
    flattenMessages: [[[]], [[{ role: "user", content: "a" }, { role: "assistant", content: "" }]]],
    sessionMatchesCwd: [["/a", "/a"], ["/a", "/b"], [null, "/a"], ["/a", null], ["", "/a"]],
    buildDiagnostic: [
      { bin: null, probe: { available: false }, connected: false, versionMismatch: null },
      { bin: "/a", probe: { available: true, path: "/a", version: "1.2" }, connected: true, versionMismatch: null },
      { bin: "/a", probe: { available: false }, connected: false, versionMismatch: { agentVersion: 2, reason: "R_2" } },
      { bin: null, probe: { available: true, path: "/p", version: "" }, connected: true, versionMismatch: null },
    ].map((rest) => [{ name: "n", command: "c \"q\"", protocolVersion: 1, ...rest }]),
    json: ["", "x", "nul", "1.0", "-0", "1e2", "1e21", "123456789012345680000", "0.1", "1e-7", "0.000001", "-1.5e-10", "5e-324", "1.7976931348623157e308", "9007199254740993", "0.30000000000000004",
      '{"b":1,"01":2,"1":3,"0":4,"4294967295":5,"4294967294":6,"a":{"2":1,"1":[{"9":1,"8":2}]}}', '{"a":1,"b":2,"a":3}', '"\\ud83d\\ude00 \\u0001\\u007f\\u2028\\b\\f"', "[null,[1,null],{}]", '["\\\\ud800"]', " [1] "].map((a) => [a]),
    ...(WINDOWS ? {} : { parseVersion: ["", " \n", "1.2.3", "tool v1.2-beta.1 (x)", "version 7", "\u001b[1;32mv0.9\u001b[0m\nmore 2.0.0", "v.1 1.", "a1.2.x", "\u001b[0m", "\u001b[K 3.4", "è 1.2.3-"].map((a) => [a]) }),
  };
  for (const [name, calls] of Object.entries(pureInputs)) {
    test(name, async () => {
      for (const args of calls) {
        const b = await rust.op("pure", { name, args });
        // Root names stand for folders in the key too.
        const a = bunSaid<Json>(`pure ${name} ${JSON.stringify(args).replaceAll(root, "{{root}}")}`);
        expect(b, JSON.stringify(args)).toEqual(a);
        // Key order too: `rawOutput` reaches the chat as text.
        if (name === "json" || name === "translateSessionUpdate") expect(JSON.stringify(b)).toBe(JSON.stringify(a));
        expect(a?.unknown).toBeUndefined();
      }
    }, 30_000);
  }

  test("the statements on `provider_sessions` do what the Bun functions do", async () => {
    const [read, write, forget] = await rust.op("pure", { name: "sql", args: [] }) as string[];
    const db = migratedDatabase(join(root, "sql.db"));
    const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`;
    const seen: Json[] = [];
    const look = (key: string) => {
      const row = db.query(read!).values("sql", key)[0];
      seen.push(row ? { providerSessionId: row[0], cwd: row[1] } : null);
    };
    for (const key of ["bun", "rust"]) db.query(write!).run("sql", key, "one", "/a", at(1), at(1));
    look("bun"); look("rust");
    for (const key of ["bun", "rust"]) db.query(write!).run("sql", key, "two", null, at(2), at(2));
    look("bun"); look("rust");
    for (const key of ["bun", "rust"]) db.query(forget!).run("sql", key);
    look("bun"); look("rust");
    db.close();
    // Recorded from `writeProviderSession` / `readProviderSession` / `forgetProviderSession` run on the same steps.
    expect(seen).toEqual(bunSaid("sql"));
    expect(seen.map((row) => row?.providerSessionId ?? null)).toEqual(["one", "one", "two", "two", null, null]);
  });

  const line = (message: Json) => `${JSON.stringify(message)}\n`;
  const peers: Record<string, Json[]> = {
    "answers, errors and what is not an answer": [["request", "a", { x: 1 }], ["request", "b"], ["request", "c"], ["request", "d"], ["request", "e"],
      ["feed", line({ id: 2, result: { v: 1 } }) + line({ id: "1", result: null }) + line({ id: 3, error: { code: -32601 } }) + line({ id: 4, error: { code: 1.5, message: "m", data: [1] } })],
      ["feed", line({ id: 2, result: 1 }) + line({ id: "q" }) + line({ id: 1.5 }) + line({ id: [7] }) + line({ id: 5, error: "text", result: 3 })]],
    "lines cut anywhere, noise, blank lines": [["feed", "{\"method\":\"no"], ["feed", "te\",\"params\":{\"n\":1}}\r"], ["feed", "\nnoise\n\n  \n3\n[]\n{}\n"], ["feed", line({ method: "note", params: 3 }) + line({ method: "note", params: [1] }) + line({ method: "note", id: null })]],
    "every request is answered, the known ones after the chunk": [["feed", line({ id: 1, method: "echo", params: { a: 1 } }) + line({ id: "s", method: "unknown" }) + line({ id: 0, method: "fail" }) + line({ method: "note" })], ["feed", line({ method: "throw" }) + line({ method: "unknown" })]],
    "close rejects all, once": [["request", "a"], ["request", "b"], ["feed", "half"], ["close", "first"], ["close", "second"], ["request", "c"], ["notify", "n"], ["feed", line({ method: "note" })]],
    "a write that fails is reported": [["notify", "unwritable", { a: 1 }], ["notify", "fine"], ["request", "unwritable"], ["close", "end"]],
  };
  for (const [name, steps] of Object.entries(peers)) {
    test(`the peer: ${name}`, async () => {
      const b = await rust.op("peer", { steps });
      const a = bunSaid<Json[]>(`peer ${name}`);
      expect(b).toEqual(a);
      expect(a.length).toBeGreaterThan(steps.length);
    });
  }
});
