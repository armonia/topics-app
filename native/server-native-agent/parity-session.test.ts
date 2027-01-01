/**
 * The Rust provider and detached turns held to what `server/providers/native`
 * did: the same whole turns, through the same turn host and against the same
 * scripted model, comparing the spec line, the requests the model got, the
 * `StreamHandler` events and what the server is told about each turn. Then the
 * journal reader, the host binary lookup and the small pure pieces. Bun's side,
 * and the server's answers to the driver, are in `parity-session.cases.json`
 * (long ones by hash).
 *
 *   cargo build --release --manifest-path native/turn-host/Cargo.toml
 *   cargo build --release --manifest-path native/server-db/Cargo.toml
 *   cargo build --manifest-path native/server-native-agent/Cargo.toml --bin driver_session
 *   bun test ./native/server-native-agent/parity-session.test.ts
 *
 * Only the fake model listens, on 127.0.0.1.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startFakeAnthropic, installFakeAnthropic, type FakeAnthropic, type FakeRound } from "../../tests/e2e/helpers/fake-anthropic-api";
import { startDriver, type Outside } from "./driver-session";
import { migratedDatabase } from "../chat-schema";
import { recordedCases } from "../recorded";

const REPO = resolve(import.meta.dir, "../..");
const TURN_HOST = process.env.TOPICS_PARITY_TURN_HOST ?? join(REPO, "native/turn-host/target/release/turn-host");
const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-session-")));
const home = join(root, "home");
const dataDir = join(root, "data");
const ws = join(root, "ws");
for (const d of [home, dataDir, ws]) mkdirSync(d, { recursive: true });
writeFileSync(join(ws, "notes.txt"), "line one\nline due 😀 «virgolette»\n");

const envKeys = ["HOME", "TOPICS_CREDENTIALS_KEYCHAIN", "TOPICS_NATIVE_DETACHED", "ANTHROPIC_BASE_URL", "TOPICS_TURN_HOST_BIN", "TOPICS_TURN_HOST_POOL", "TOPICS_CACHE_KEEPALIVE", "TOPICS_HOME", "CLAUDE_EFFORT", "TOPICS_CLAUDE_EFFORT", "CLAUDE_MODEL", "CLAUDE_MAX_TOKENS"] as const;
const previousEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
for (const k of envKeys) delete process.env[k];
Object.assign(process.env, {
  TOPICS_HOME: join(root, "topics-test-no-home-1"),
  HOME: home,
  TOPICS_CREDENTIALS_KEYCHAIN: "0",
  TOPICS_TURN_HOST_BIN: TURN_HOST,
  TOPICS_TURN_HOST_POOL: "0",
  TOPICS_CACHE_KEEPALIVE: "off",
});

/** The events a turn can tell. */
type StreamHandler = Record<string, (...args: any[]) => void>;

const cases = recordedCases(import.meta.path, { root, repo: REPO, turnHost: TURN_HOST, topicsHome: process.env.TOPICS_HOME ?? join(home, ".topics") });
/** What differs from one run to the next: folders, ports, pids. */
const masked = (value: unknown) => JSON.stringify(value ?? null)
  .replaceAll(TURN_HOST, "{turnHost}").replaceAll(root, "{root}").replaceAll(encodeURIComponent(root), "{root}").replaceAll(REPO, "{repo}")
  .replace(/127\.0\.0\.1:\d+/g, "{api}").replace(/[^"\\ ]*\/topics-test-no-home-\d+/g, "{topicsHome}").replace(/serverPid(\\*)":[1-9]\d*/g, 'serverPid$1":1');
const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
/** An answer as it is compared: masked, a long one by length and hash. */
const kept = (value: unknown) => { const text = masked(value); return text.length <= 600 ? text : `${text.length} ${sha(text)}`; };
/** What Bun answered. */
/** What Bun answered. */
const bunSaid = <T = any>(key: string): T => cases.take<T>(key);

const { parseClaudeModelId } = await import("../../shared/claude-model-id");
/** The table the recorded answers were taken with; it left `shared/` with the Bun server. */
const CLAUDE_NEWEST = { opus: "claude-opus-5-6", sonnet: "claude-sonnet-5-6", haiku: "claude-haiku-5-5", fable: "claude-fable-5-2" } as const;
const { nativeModelId } = await import("../../shared/task-coding-models");
const { toolCallResultText } = await import("../../shared/lean-tool-call");
const dbPath = join(dataDir, "topics.db");
const db = migratedDatabase(dbPath);

// ── Threads and topics ──────────────────────────────────────────────────────

const threads: Record<string, any[]> = {
  "topic:parity-rehydrate": [
    { role: "user", content: "read the notes", id: "u1" },
    { role: "assistant", content: "Looking. Done: two lines.", id: "a1", toolCalls: [{ id: "call 1", name: "Read File", args: { path: "notes.txt" }, result: "line one", status: "done", contentOffset: 9 }] },
    { role: "user", content: "SCEN:after-restart", id: "u2" },
  ],
};
const loadThread = (sk: string) => threads[sk] ?? [];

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

/** What the Rust provider asks for: the server's answers as Bun gave them, the rest as this test holds it. */
const live: Outside = {
  parseModel: (id) => { const p = parseClaudeModelId(id); return p ? { family: p.family, version: p.rank } : null; },
  newestTested: (f) => CLAUDE_NEWEST[f as keyof typeof CLAUDE_NEWEST] ?? null,
  nativeModelId: (m) => nativeModelId(m),
  toolCallResultText: (c) => toolCallResultText(c) ?? null,
  mcpToolSpecs: () => [],
  compactAt: () => null,
  steerClose: () => null,
  deliverStray: () => null,
  ensureWorkspace: () => null,
  recordUsage: (sk, u, model) => { push(rustUsage, sk, [u, model]); },
  recordTurnEnd: (sk, info) => { push(rustEnds, sk, info); },
  loadActiveThread: (sk) => loadThread(sk),
  // The token file is the server's: nothing here reads it.
  issueToken: () => {},
};
const answered = new Map<string, unknown>();
const outside = new Proxy(live, {
  get: (_t, name: string) => live[name] ?? ((...args: unknown[]) => {
    const key = `port ${name} ${sha(masked(args))}`;
    // The long tables do not change between two questions: kept once.
    if (answered.has(key)) return answered.get(key);
    const answer = bunSaid(key);
    if (name === "toolsForProfile" || name === "toolNames") answered.set(key, answer);
    return answer;
  }),
});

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
let rustFake: FakeAnthropic;
let undoFake: () => void;
let driver: ReturnType<typeof startDriver>;

beforeAll(async () => {
  if (!existsSync(TURN_HOST)) throw new Error(`no turn host at ${TURN_HOST}: cargo build --release --manifest-path native/turn-host/Cargo.toml`);
  rustFake = await startFakeAnthropic(scripts);
  // The model is named in the environment: that variable wins over settings.json.
  undoFake = installFakeAnthropic(home, rustFake.baseUrl);
  driver = startDriver(outside, { ANTHROPIC_BASE_URL: rustFake.baseUrl });
  await driver.run("init", { tree: REPO, db: dbPath, defaultWorkspace: null, model: null });
}, 30_000);

afterAll(async () => {
  driver?.stop();
  undoFake?.();
  await rustFake?.close();
  db.close();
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

const turns = new Map<string, number>();
/** One turn on Rust; everything observable must be what it was on Bun. */
async function turn(sk: string, { message, options = {} }: Turn) {
  const nth = (turns.get(sk) ?? 0) + 1;
  turns.set(sk, nth);
  const n = `${sk} ${nth}`;
  const marks = { rustWrote: driver.wrote.length, rustEvents: driver.events.length, rust: rustFake.requests.length, rustUsage: (rustUsage.get(sk) ?? []).length };
  const theirs = bunSaid(`turn ${n}`);
  rustEnds.delete(sk);
  await driver.run("send", { sessionKey: sk, message, options });
  const rustEvents = plain(driver.events.slice(marks.rustEvents));
  const rustSpecs = driver.wrote.slice(marks.rustWrote);
  expect(rustSpecs.map(kept)).toEqual(theirs.specs);
  expect(rustEvents.map(kept)).toEqual(theirs.events);
  expect(requests(rustFake, marks.rust).map(kept)).toEqual(theirs.requests);
  expect(kept(rustEnds.get(sk)?.at(-1) ?? null)).toEqual(theirs.end);
  // The spend registry: what Rust reported is what Bun's held for the session.
  const total = (k: string) => (rustUsage.get(sk) ?? []).reduce((sum, [u]) => sum + u[k], 0);
  expect(["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"].map(total)).toEqual(theirs.spent);
  return { events: rustEvents, spec: rustSpecs[0] ? JSON.parse(rustSpecs[0]) : null, requests: requests(rustFake, marks.rust), usage: (rustUsage.get(sk) ?? []).slice(marks.rustUsage) };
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
    topicRow(sk, { project_path: ws, effort: "high", autonomy_level: "yolo", permission_policy: "yolo" });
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
    const tail = (e: Array<[string, unknown[]]>) => plain(e.filter(([n]) => n !== "onTextDelta")).map(([n, a]: any) => [n, n === "onAborted" ? { ...a[0], result: "" } : null]);
    const theirs = bunSaid("stop");
    const mark = driver.events.length;
    rustEnds.delete(sk);
    await run(
      () => driver.run("send", { sessionKey: sk, message: "SCEN:slow", options: {} }),
      () => driver.events.slice(mark).filter(([n]) => n === "onTextDelta").length >= 2,
      () => driver.run("abort", { sessionKey: sk, reason: "user" }),
    );
    const rustEvents = driver.events.slice(mark);
    expect(kept(tail(rustEvents))).toEqual(theirs.events);
    expect(theirs.names).toContain("onAborted");
    expect(kept(rustEnds.get(sk)?.at(-1))).toEqual(theirs.end);
  }, 40_000);

  test("complete(): the answer, its usage and price; a refusal throws", async () => {
    const messages = [{ role: "user", content: "SCEN:side" }];
    const bodies = (f: FakeAnthropic) => requests(f, f.requests.length - 1).map((x) => kept(x.body));
    const theirs = bunSaid("complete");
    const b = await driver.run("complete", { messages, options: { purpose: "title" } });
    expect(b).toEqual(theirs.answer);
    expect(bodies(rustFake)).toEqual(theirs.bodies);
    const bad = [{ role: "user", content: "SCEN:side-refused" }];
    const thrown = bunSaid<string>("complete refused");
    expect((await driver.run("complete", { messages: bad, options: {} })).throws).toBe(thrown);
    expect(thrown.length).toBeGreaterThan(0);
  }, 40_000);

  test("/compact, the epoch, the probes, the models and the diagnosis", async () => {
    for (const sk of ["topic:parity-plain", "topic:parity-never"]) {
      const compacted = bunSaid(`compactNow ${sk}`);
      expect(await driver.run("compactNow", { sessionKey: sk })).toEqual(compacted as never);
      expect(await driver.run("epoch", { sessionKey: sk })).toBe(bunSaid(`epoch ${sk}`));
      const probes = await driver.run("probes", { sessionKey: sk });
      expect(probes).toEqual(bunSaid(`probes ${sk}`));
    }
    for (const model of [null, "opus", "claude-haiku-4-5", "sonnet[1m]", "gpt-x"]) {
      expect(await driver.run("models", { model })).toEqual(bunSaid(`models ${model}`));
    }
    expect(kept(await driver.run("diagnose", {}))).toEqual(bunSaid("diagnose"));
    expect(bunSaid("default model")).toBe(CLAUDE_NEWEST.sonnet);
  }, 40_000);

  test("a host that cannot start: the same message in the chat", async () => {
    const missing = join(root, "no-such-turn-host");
    process.env.TOPICS_TURN_HOST_BIN = missing;
    const other = startDriver(outside, { ANTHROPIC_BASE_URL: rustFake.baseUrl, TOPICS_TURN_HOST_BIN: missing });
    try {
      await other.run("init", { tree: REPO, db: dbPath });
      const theirs = bunSaid<string>("missing host");
      await other.run("send", { sessionKey: "topic:parity-missing", message: "SCEN:plain", options: {} });
      expect(masked(plain(other.events))).toEqual(theirs);
      expect(String((other.events as any)[0]?.[1][0])).toContain(missing);
    } finally {
      process.env.TOPICS_TURN_HOST_BIN = TURN_HOST;
      other.stop();
    }
  }, 40_000);
});

// ── The journal ─────────────────────────────────────────────────────────────

describe("the journal reader", () => {
  const extra = ["not json\n", "\n", "[1]\n", "{\"e\":3}\n", "{\"e\":\"error\",\"msg\":\"late\"}\n", "{\"e\":\"aborted\"}\n", "{\"e\":\"text\",\"d\":\"cut"];

  test("folds the same lines, cut anywhere, into the same events and state", async () => {
    // The lines Bun's journal writes for these calls.
    const written = bunSaid<string[]>("journal lines");
    const bytes = Buffer.from(written.join("") + extra.join("") + "");
    for (const size of [1, 3, 7, 4096]) {
      const chunks: Buffer[] = [Buffer.from([0xff, 0x0a])];
      for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
      const theirs = bunSaid(`journal cut at ${size}`);
      const mark = driver.events.length;
      const state = await driver.run("journal", { chunks: chunks.map((c) => c.toString("base64")) });
      expect(plain(driver.events.slice(mark))).toEqual(theirs.events);
      expect(state).toEqual(theirs.state);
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
      expect(await driver.run("detachedEnd", { terminal, exitCode })).toEqual(bunSaid(`detached end ${JSON.stringify([terminal, exitCode])}`));
    }
  });

  test("the host pool", async () => {
    for (const env of [{}, { TOPICS_TURN_HOST_POOL: "0" }, { TOPICS_TURN_HOST_POOL_MAX: "9", TOPICS_TURN_HOST_POOL_LIFETIME: "x" }, { TOPICS_TURN_HOST_POOL_MAX: "0", TOPICS_TURN_HOST_POOL_LIFETIME: " 7 " }]) {
      expect(await driver.run("pool", { env })).toEqual(bunSaid(`pool ${JSON.stringify(env)}`));
    }
  });

  test("the host's log lines", async () => {
    const chunks = ["[native] round: ", "x=1\n  warning «è»\n\n", "y".repeat(2500) + "😀\n", "tail without newline"].map((c) => Buffer.from(c));
    const lines = bunSaid("host log");
    expect(await driver.run("hostLog", { id: "native:k", chunks: chunks.map((c) => c.toString("base64")) })).toEqual(lines);
  });

  test("where the binary is and what is said when it is missing", async () => {
    const sourceless = join(root, "install");
    const places = [
      { env: {}, execPath: join(sourceless, "topics-server"), platform: "linux" },
      { env: { TOPICS_TURN_HOST_BIN: "/x/y" }, execPath: "/a/bun", platform: "linux" },
      { env: {}, execPath: "/nowhere/bun", platform: "linux" },
      { env: {}, execPath: "/nowhere/bun", platform: "win32" },
      { env: {}, execPath: TURN_HOST, platform: "linux" },
    ];
    for (const [i, c] of places.entries()) {
      const theirs = bunSaid(`host binary ${i}`);
      const got = await driver.run("hostBinary", { ...c, tree: REPO });
      expect(got).toEqual(theirs);
    }
  });

  test.skipIf(process.platform === "win32")("why a binary does not work", async () => {
    const make = (name: string, body: string, mode = 0o755) => {
      const p = join(root, name);
      writeFileSync(p, body);
      chmodSync(p, mode);
      return p;
    };
    const binaries: Array<[string, number]> = [
      [TURN_HOST, 15_000], [make("dies", "#!/bin/sh\necho 'no luck «x»' >&2\nexit 3\n"), 15_000], [make("silent", "#!/bin/sh\nexit 2\n"), 15_000],
      [make("hangs", "#!/bin/sh\nexec sleep 30\n"), 1_500], [make("plain", "not a program", 0o644), 15_000], [join(root, "absent"), 15_000],
    ];
    for (const [i, [bin, timeoutMs]] of binaries.entries()) {
      expect(await driver.run("probe", { bin, timeoutMs })).toBe(bunSaid(`probe ${i}`));
    }
  }, 30_000);

  test("the system prompt", async () => {
    for (const workspace of [true, false]) for (const globalOrchestrator of [true, false]) for (const delegate of [true, false]) for (const base of [undefined, "", "BASE"]) {
      const key = `system prompt ${JSON.stringify([workspace, globalOrchestrator, delegate, base ?? null])}`;
      const a = bunSaid<string>(key);
      const delegation = delegate ? bunSaid<string>("delegation policy") : null;
      expect(kept(await driver.run("systemPrompt", { base, workspace, globalOrchestrator, language: "LANG", delegation }))).toBe(a);
    }
  });

  test("/compact on a long history, and refused while a turn runs", async () => {
    const history: any[] = [{ role: "user", content: "start" }];
    for (let i = 0; i < 12; i++) {
      history.push({ role: "assistant", content: [{ type: "text", text: `step ${i}` }, { type: "tool_use", id: `t${i}`, name: "read_file", input: { path: "f", note: "n".repeat(500) } }] });
      history.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "r".repeat(20_000) }] });
    }
    history.push({ role: "assistant", content: "end" });
    for (const [i, [h, charsPerToken, busy]] of ([[history, 4, false], [history, 2.5, false], [history.slice(0, 1), 4, false], [history, 4, true]] as const).entries()) {
      const theirs = bunSaid(`compact history ${i}`);
      const got = await driver.run("compactHistory", { history: h, charsPerToken, busy });
      expect(got.result).toEqual(theirs.result);
      expect(kept(got.history)).toBe(theirs.history);
    }
  });
});
