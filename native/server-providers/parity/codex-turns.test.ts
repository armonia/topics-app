/**
 * @covers RUSTSRV-05
 * Whole turns: `CodexProvider` of Bun and of Rust drive the same fake `codex`
 * CLI, on two homes with the same content. Events, stored thread ids, forks and
 * the argv and prompt each process received must be equal.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDriver } from "./harness";

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-codex-turns-")));
const sides = ["bun", "rust"].map((name) => {
  const dir = join(root, name);
  mkdirSync(join(dir, "codex-home", "sessions", "2026", "09", "10"), { recursive: true });
  mkdirSync(join(dir, "work"), { recursive: true });
  return { dir, home: join(dir, "codex-home"), work: join(dir, "work") };
});
const [bun, rust] = sides as [(typeof sides)[0], (typeof sides)[0]];
const binary = join(root, "fake-codex");
writeFileSync(binary, `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log("codex 1.0.0"); process.exit(0); }
const input = await Bun.stdin.text();
const out = (e) => console.log(typeof e === "string" ? e : JSON.stringify(e));
const mode = argv[1] === "resume" ? "resume" : argv[1] === "fork" ? "fork" : "fresh";
const word = (input.match(/scenario:(\\w+)/g) ?? ["scenario:ok"]).at(-1).slice(9);
const day = join(process.env.CODEX_HOME, "sessions", "2026", "09", "10");
const say = (text) => out({ type: "item.completed", item: { id: "item_1", type: "agent_message", text } });
const thread = "thread-" + word + "-" + mode;
const start = () => { out({ type: "thread.started", thread_id: thread }); writeFileSync(join(day, "rollout-x-" + thread + ".jsonl"), JSON.stringify({ type: "session_meta", payload: { id: thread, cwd: "/w", session_id: thread } }) + "\\n"); };
const report = () => say(JSON.stringify({ mode, cwd: basename(process.cwd()), argv, input, home: basename(process.env.CODEX_HOME), secret: process.env.NOT_ALLOWED ?? null }));
if (argv[0] === "exec" && argv[1] === "--json" && !argv.includes("--skip-git-repo-check") || argv.includes("--ephemeral")) {
  if (word === "fail") { console.error("nope"); process.exit(3); }
  if (word === "hang") await new Promise((r) => setTimeout(r, 60000));
  if (word === "native") { Bun.spawn(["sleep", "60"], { stdio: ["inherit", "inherit", "inherit"] }); await new Promise((r) => setTimeout(r, 60000)); }
  if (word === "plain") { out("  just text  "); process.exit(0); }
  report(); out({ type: "turn.completed", usage: { input_tokens: 9, output_tokens: 2, cached_input_tokens: 3 } });
  process.exit(0);
}
if (mode !== "fresh" && word === "failresume") { out({ type: "item.completed", item: { id: "item_0", type: "file_change", status: "completed", changes: [{ path: "/repo/a", kind: "update" }] } }); console.error("simulated"); process.exit(1); }
if (word === "fail") { console.error("line1\\nline2"); process.exit(3); }
start();
if (word === "plain") { out("plain words"); out("null"); out("42"); out('"str"'); process.stdout.write("split\\u2028here\\rand\\r\\nthere\\n\\n   \\n{broken\\ntail without newline"); process.exit(0); }
if (word === "failresume") out({ type: "item.completed", item: { id: "item_0", type: "file_change", status: "completed", changes: [{ path: "/repo/c", kind: "update" }] } });
if (word === "turnfailed") { out({ type: "turn.failed", error: { message: "context too long" } }); process.exit(1); }
if (word === "suicide") { say("bye"); await Bun.sleep(50); process.kill(process.pid, "SIGINT"); await Bun.sleep(5000); }
if (word === "hang") { process.on("SIGINT", () => { out({ type: "turn.failed", error: { message: "interrupted" } }); process.exit(130); }); say("partial"); await Bun.sleep(60000); }
if (word === "stubborn") { process.on("SIGINT", () => {}); process.on("SIGTERM", () => {}); say("partial"); await Bun.sleep(60000); }
if (word === "sub") {
  writeFileSync(join(day, "rollout-y-child-" + mode + ".jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "child", cwd: "/w", session_id: thread } }) + "\\n" +
    JSON.stringify({ timestamp: new Date(Date.now() + 1000).toISOString(), payload: { type: "item_completed", item: { type: "FileChange", id: "i", status: "completed", changes: { "/repo/new": { type: "add" }, "/repo/old": { type: "update" } } } } }) + "\\n");
}
out({ type: "token_count", info: { last_token_usage: { input_tokens: 100, output_tokens: 1 }, model_context_window: 1000 } });
report();
out({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 6 } });
`, { mode: 0o700 });

const before = { ...process.env };
let modules: Awaited<ReturnType<typeof load>>;
async function load() {
  return {
    db: await import("../../../scripts/lib/db/db"),
    codex: await import("../../../server/providers/codex"),
    bin: await import("../../../server/lib/codex-bin"),
    handoff: await import("../../../server/providers/handoff"),
    session: await import("../../../server/providers/claude-code-session"),
    effort: await import("../../../server/lib/topics-agent-prompt"),
    forks: await import("../../../server/lib/chat-fork-store"),
  };
}
let driver: ReturnType<typeof startDriver>;
let rustDb: Database;

beforeAll(async () => {
  process.env.TOPICS_HOME = join(root, "topics-home");
  process.env.CODEX_HOME = bun.home;
  process.env.CODEX_BIN = binary;
  process.env.NOT_ALLOWED = "secret";
  modules = await load();
  modules.db.initDatabase(join(import.meta.dir, "..", "..", ".."), bun.dir);
  modules.bin._resetCodexBinCache();
  rustDb = new Database(join(rust.dir, "topics.db"));
  rustDb.run("PRAGMA journal_mode = WAL");
  rustDb.run("CREATE TABLE codex_sessions (session_key TEXT PRIMARY KEY, codex_thread_id TEXT, created_at TEXT, updated_at TEXT)");
  rustDb.run("CREATE TABLE topics (session_key TEXT, mcp_policy TEXT, effort TEXT)");
  driver = startDriver({ ...process.env });
});

afterAll(() => {
  driver?.stop();
  rustDb?.close();
  modules?.db.closeDatabase();
  for (const key of ["TOPICS_HOME", "CODEX_HOME", "CODEX_BIN", "NOT_ALLOWED"]) {
    if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key];
  }
  modules?.bin._resetCodexBinCache();
  rmSync(root, { recursive: true, force: true });
});

type Send = { message: string; options?: Record<string, unknown>; stopAfterMs?: number; thenSend?: string };
type Events = Array<Record<string, unknown>>;

function recorder() {
  const events: Events = [];
  let finish: () => void;
  const done = new Promise<void>((r) => { finish = r; });
  const push = (type: string, body: object) => events.push(JSON.parse(JSON.stringify({ type, ...body })));
  const handler = {
    onTextDelta: (text: string, fullText: string) => push("textDelta", { text, fullText }),
    onToolStart: (toolCallId: string, name: string, args?: object) => push("toolStart", { toolCallId, name, args }),
    onToolResult: (toolCallId: string, result: string, isError?: boolean) => push("toolResult", { toolCallId, result, isError }),
    onContextSize: (tokens: number, model?: string, windowTokens?: number) => push("contextSize", { tokens, model, windowTokens }),
    onDone: (message: object) => { push("done", { message }); finish(); },
    onAborted: (message: object) => { push("aborted", { message }); finish(); },
    onError: (error: string) => { push("error", { error }); if (error.startsWith("Codex exited") || error.startsWith("Codex CLI") || error.startsWith("Global")) finish(); },
  };
  return { events, handler, done };
}

/** Without the wall-clock time of the turn. */
const timeless = (events: Events) => events.map((e) => {
  const message = e.message as Record<string, unknown> | undefined;
  if (!message) return e;
  expect(typeof message.durationMs).toBe("number");
  const { durationMs: _, ...rest } = message;
  return { ...e, message: rest };
});

const row = (db: { prepare: (s: string) => { get: (k: string) => unknown } }, key: string) =>
  (db.prepare("SELECT codex_thread_id FROM codex_sessions WHERE session_key = ?").get(key) as { codex_thread_id?: string } | null)?.codex_thread_id ?? null;

let n = 0;
async function conversation(sends: Send[], setup: { policy?: string; effort?: string; stored?: string; fork?: "unchanged" | "moved"; host?: Record<string, unknown> } = {}) {
  const sessionKey = `topic:parity-${++n}`;
  const bunDb = modules.db.getDatabase();
  bunDb.prepare("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, mcp_policy, effort) VALUES (?, ?, ?, ?, 'now', 'now', ?, ?)")
    .run(sessionKey, sessionKey, sessionKey, sessionKey, setup.policy ?? null, setup.effort ?? null);
  rustDb.prepare("INSERT INTO topics (session_key, mcp_policy, effort) VALUES (?, ?, ?)").run(sessionKey, setup.policy ?? null, setup.effort ?? null);
  if (setup.stored) {
    for (const [db, side] of [[bunDb, bun], [rustDb, rust]] as const) {
      db.prepare("INSERT INTO codex_sessions (session_key, codex_thread_id, created_at, updated_at) VALUES (?, ?, 'now', 'now')").run(sessionKey, setup.stored);
      writeFileSync(join(side.home, "sessions/2026/09/10", `rollout-x-${setup.stored}.jsonl`), "");
    }
  }
  let fork: Record<string, unknown> | undefined;
  if (setup.fork) {
    const parent = `parent-${n}`;
    const body = JSON.stringify({ type: "session_meta" }) + "\n";
    for (const side of sides) writeFileSync(join(side.home, "sessions/2026/09/10", `rollout-x-${parent}.jsonl`), body);
    const parentAt = String(body.length + (setup.fork === "moved" ? 1 : 0));
    fork = { runtime: "codex-cli", parentRef: parent, parentAt };
    modules.forks.insertChatFork(bunDb, { sessionKey, parentTopicId: "p", parentName: "P", forkPointMessageId: "m", runtime: "codex-cli", parentRef: parent, parentAt, branchRef: null, createdAt: "now" });
  }

  const history = sends[0]?.options?.history as never;
  const profile = modules.codex.codexTopicsMcpProfile(false, setup.policy);
  const host = {
    env: { CODEX_HOME: rust.home, CODEX_BIN: binary, PATH: process.env.PATH, HOME: process.env.HOME, NOT_ALLOWED: "secret" },
    bridge: modules.session.topicsMcpBridgeSpec(sessionKey, profile),
    effort: modules.effort.resolveCodexReasoningEffort(),
    preamble: history ? modules.handoff.freshSessionPreamble(sessionKey, history) : "",
    fork,
    ...setup.host,
  };

  process.env.CODEX_HOME = bun.home;
  const provider = new modules.codex.CodexProvider({ type: "codex", defaultWorkspace: bun.work });
  const bunTurns = [];
  for (const send of sends) {
    const turn = recorder();
    const outcome = await provider.sendChat(sessionKey, send.message, turn.handler as never, send.options as never);
    let second: unknown;
    if (send.stopAfterMs) {
      await Bun.sleep(send.stopAfterMs);
      const aliveBefore = provider.isTurnProcessAlive(sessionKey);
      await provider.abort(sessionKey);
      if (send.thenSend) {
        const next = recorder();
        const sent = await provider.sendChat(sessionKey, send.thenSend, next.handler as never, send.options as never);
        await next.done;
        second = { sent: !!sent.runId, events: timeless(next.events), aliveBefore };
      }
    }
    if (outcome.runId) await turn.done;
    bunTurns.push({ sent: !!outcome.runId, events: timeless(turn.events), ...(second ? { second } : {}) });
  }

  const answer = await driver.ask("codex.turns", {
    config: { defaultWorkspace: rust.work }, db: join(rust.dir, "topics.db"), dataDir: rust.dir, host,
    sends: sends.map((s) => ({ sessionKey, ...s })),
  });
  expect(answer.err).toBeUndefined();
  const result = answer.ok as { turns: Array<{ sent: boolean; events: Events; second?: { sent: boolean; events: Events; aliveBefore: boolean } }>; calls: string[] };
  const rustTurns = result.turns.map((t) => ({ ...t, events: timeless(t.events), ...(t.second ? { second: { ...t.second, events: timeless(t.second.events) } } : {}) }));
  // The two sides differ only in the folder that holds them.
  const neutral = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(rust.dir, "<side>").replaceAll(bun.dir, "<side>"));
  expect(neutral(rustTurns)).toEqual(neutral(bunTurns));
  expect(row(rustDb, sessionKey)).toBe(row(bunDb, sessionKey));
  if (setup.fork) {
    expect(result.calls.includes(`consumeFork ${sessionKey}`)).toBe(modules.forks.readForkOrigin(bunDb, sessionKey)?.parentRef === null);
  }
  return bunTurns;
}

const history = [{ role: "user", content: "earlier turn" }, { role: "assistant", content: "earlier reply" }];
const said = (turns: Awaited<ReturnType<typeof conversation>>, i = 0) => JSON.stringify(turns[i]!.events);

describe("whole turns", () => {
  test("a fresh turn with history, then its resume", async () => {
    const turns = await conversation([{ message: "scenario:ok first", options: { history, model: "gpt-fixture" } }, { message: "scenario:ok second", options: { history } }], { effort: "low", policy: "bridge-only" });
    expect(said(turns)).toContain("earlier reply");
    expect(said(turns, 1)).toContain("thread-ok-fresh");
  });

  test("plain text, `null`, and every line break readline knows", async () => {
    await conversation([{ message: "scenario:plain" }]);
  });

  test("a failed turn, a failed exit and a death by signal", async () => {
    await conversation([{ message: "scenario:turnfailed" }]);
    await conversation([{ message: "scenario:fail" }]);
    await conversation([{ message: "scenario:suicide" }]);
  });

  test("a resume that dies retries once, fresh, with its own call ids", async () => {
    const turns = await conversation([{ message: "scenario:failresume go", options: { history } }], { stored: "stale-1" });
    expect(said(turns)).toContain("retry:item_0:0");
  });

  test("a pending fork: taken, dying, and overtaken by its parent", async () => {
    await conversation([{ message: "scenario:ok branch", options: { history } }], { fork: "unchanged" });
    await conversation([{ message: "scenario:failresume branch", options: { history } }], { fork: "unchanged" });
    await conversation([{ message: "scenario:ok branch", options: { history } }], { fork: "moved" });
  });

  test("a stored thread whose rollout is gone starts fresh", async () => {
    const turns = await conversation([{ message: "scenario:fail" }, { message: "scenario:ok" }]);
    expect(turns).toHaveLength(2);
  });

  test("the patches of sub-agents, read back before the turn ends", async () => {
    const turns = await conversation([{ message: "scenario:sub" }]);
    expect(said(turns)).toContain("child:i:1");
  });

  test("a Stop, and a send right after it", async () => {
    const turns = await conversation([{ message: "scenario:hang", stopAfterMs: 700, thenSend: "scenario:ok after" }]);
    expect(said(turns)).toContain('"aborted"');
  }, 20_000);

  test("a child that ignores the Stop is killed after the grace", async () => {
    const turns = await conversation([{ message: "scenario:stubborn", stopAfterMs: 700, thenSend: "scenario:ok after" }]);
    expect(said(turns)).toContain('"aborted"');
  }, 20_000);
});

test("one-shot completions", async () => {
  process.env.CODEX_HOME = bun.home;
  const provider = new modules.codex.CodexProvider({ type: "codex", defaultWorkspace: bun.work, model: "cfg" });
  const host = { env: { CODEX_HOME: rust.home, CODEX_BIN: binary, PATH: process.env.PATH, HOME: process.env.HOME } };
  const cases: Array<{ content: string; options?: Record<string, unknown> }> = [
    { content: "scenario:ok" }, { content: "scenario:ok", options: { model: "m", reasoningEffort: "low" } }, { content: "scenario:plain" },
    { content: "scenario:fail" }, { content: "scenario:hang", options: { timeoutMs: 500 } }, { content: "scenario:native", options: { timeoutMs: 500 } },
    { content: "scenario:ok", options: { isolated: true } },
  ];
  for (const c of cases) {
    const messages = [{ role: "system" as const, content: "sys" }, { role: "assistant" as const, content: "a" }, { role: "user" as const, content: c.content }];
    let expected: unknown;
    try { expected = { ok: await provider.complete(messages, c.options as never) }; } catch (e) { expected = { err: (e as Error).message }; }
    const actual = await driver.ask("codex.complete", { config: { defaultWorkspace: rust.work, model: "cfg" }, db: join(rust.dir, "topics.db"), dataDir: rust.dir, host, messages, options: c.options ?? {} });
    const neutral = (v: unknown) => JSON.parse(JSON.stringify(v)
      .replaceAll(rust.dir, "<side>").replaceAll(bun.dir, "<side>")
      .replace(/topics-codex-classifier-[\w-]+/g, "<scratch>"));
    expect({ c, ...neutral(actual) }).toEqual({ c, ...neutral(expected) });
  }
}, 30_000);

test("no CLI, a CLI that cannot start, and the diagnosis", async () => {
  const noCli = await driver.ask("codex.turns", { config: {}, db: join(rust.dir, "topics.db"), host: { env: {} }, sends: [{ sessionKey: "topic:no-cli", message: "m" }] });
  expect((noCli.ok as { turns: unknown }).turns).toEqual([{ sent: false, events: [{ type: "error", error: "Codex CLI not found. Install it and run `codex login`." }] }]);

  // A spawn that fails says it twice, as Bun does.
  const unrunnable = join(root, "unrunnable");
  writeFileSync(unrunnable, "x", { mode: 0o700 });
  process.env.CODEX_BIN = unrunnable;
  modules.bin._resetCodexBinCache();
  const provider = new modules.codex.CodexProvider({ type: "codex", defaultWorkspace: join(root, "no-such-dir") });
  const turn = recorder();
  await provider.sendChat("topic:cannot", "m", turn.handler as never);
  await turn.done;
  const rustSide = await driver.ask("codex.turns", { config: { defaultWorkspace: join(root, "no-such-dir") }, db: join(rust.dir, "topics.db"), host: { env: { CODEX_BIN: unrunnable, CODEX_HOME: rust.home } }, sends: [{ sessionKey: "topic:cannot", message: "m" }] });
  expect((rustSide.ok as { turns: Array<{ events: Events }> }).turns[0]!.events).toEqual(turn.events);

  process.env.CODEX_BIN = binary;
  modules.bin._resetCodexBinCache();
  writeFileSync(join(bun.home, "auth.json"), "{}");
  writeFileSync(join(rust.home, "auth.json"), "{}");
  process.env.CODEX_HOME = bun.home;
  const diagnostic = await new modules.codex.CodexProvider({ type: "codex" }).diagnose();
  const status = await driver.ask("codex.status", { db: join(rust.dir, "topics.db"), host: { env: { CODEX_BIN: binary, CODEX_HOME: rust.home }, version: diagnostic.version } });
  expect((status.ok as { diagnostic: unknown }).diagnostic).toEqual(JSON.parse(JSON.stringify(diagnostic)));
});
