/**
 * @covers RUSTSRV-05
 * The `engine` area of the Rust port held to what Bun's `ClaudeCodeProvider`
 * did: the same scenarios against the same scripted fake CLI, directly and
 * through the ai-bridge daemon, and the handler calls, the argv and stdin the
 * CLI received and the `claude_code_sessions` rows compared with the ones in
 * `parity-engine.cases.json`. A restart kills the driver process: the daemon and
 * its children survive it.
 *
 *   cargo build --release --manifest-path native/server-db/Cargo.toml
 *   cargo build --manifest-path native/server-claude-code/Cargo.toml --bin driver_engine --bin topics-ai-bridge
 *   bun test ./native/server-claude-code/parity-engine.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migratedDatabase } from "../chat-schema";
import { recordedCases } from "../recorded";

const REPO = resolve(import.meta.dir, "../..");
const BINARY = join(import.meta.dir, "target", process.env.PARITY_PROFILE ?? "debug", "driver_engine");
const RUST_DAEMON = join(import.meta.dir, "target", process.env.PARITY_PROFILE ?? "debug", "topics-ai-bridge");
const root = mkdtempSync(join(process.env.PARITY_ROOT ?? tmpdir(), "pe-"));
const cases = recordedCases(import.meta.path, { root, rootName: root.replace(/[^a-zA-Z0-9]/g, "-"), repo: REPO, bun: process.execPath });
/** The only environment handed to the CLI: the same on every machine. */
const agentEnv = () => ({ HOME: join(root, "home"), PATH: process.env.PATH ?? "" });

const FAKE_CLI = `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
const argv = process.argv.slice(2);
const key = basename(argv[argv.indexOf("--mcp-config") + 1] ?? "none", ".json");
const log = (o) => appendFileSync(join(dirname(import.meta.path), "log-" + key + ".ndjson"), JSON.stringify(o) + "\\n");
log({ argv });
const resumed = argv.includes("--resume");
const SID = "00000000-0000-4000-8000-000000000001";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const init = () => out({ type: "system", subtype: "init", session_id: SID, model: "fake", tools: [] });
const assistant = (content, extra = {}) => out({ type: "assistant", message: { role: "assistant", content, model: "fake", ...extra } });
const say = (text, extra) => assistant([{ type: "text", text }], extra);
const user = (content, extra = {}) => out({ type: "user", message: { role: "user", content }, ...extra });
const result = (text, extra = {}) => out({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: text, duration_ms: 5, total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 2 }, ...extra });
const answer = (text) => { init(); say(text, { id: "msg_a", usage: { input_tokens: 10, output_tokens: 4 } }); result(text); };
const stream = (event) => out({ type: "stream_event", event });
let working = false;
let asking = false;
process.on("SIGINT", () => {
  if (working) {
    user([{ type: "tool_result", is_error: true, tool_use_id: "toolu_long", content: "rejected" }]);
    user([{ type: "text", text: "[Request interrupted by user for tool use]" }]);
    out({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 3, result: "" });
  }
  setTimeout(() => process.exit(0), 250);
});
async function handle(text) {
  if (text.startsWith("work")) {
    init();
    assistant([{ type: "tool_use", id: "toolu_long", name: "Bash", input: { command: "sleep 600" } }]);
    working = true;
  } else if (text.startsWith("tools")) {
    init();
    stream({ type: "content_block_start", index: 0, content_block: { type: "thinking" } });
    stream({ type: "content_block_stop", index: 0 });
    stream({ type: "content_block_start", index: 1, content_block: { type: "text" } });
    stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Read" } });
    stream({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_r", name: "Read" } });
    stream({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"file_' } });
    stream({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: 'path":"/x"}' } });
    stream({ type: "content_block_stop", index: 2 });
    const usage = { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 8, cache_creation: { ephemeral_1h_input_tokens: 3 } };
    assistant([{ type: "text", text: "Reading now." }], { id: "msg_1", usage });
    assistant([{ type: "tool_use", id: "toolu_r", name: "Read", input: { file_path: "/x" } }, { type: "tool_use", id: "toolu_g", name: "Grep", input: { pattern: "a" } }], { id: "msg_1", usage });
    assistant([{ type: "tool_use", id: "toolu_g", name: "Grep", input: { pattern: "a" } }], { id: "msg_2", usage });
    user([{ type: "tool_result", tool_use_id: "toolu_r", content: [{ type: "text", text: "body" }, { type: "image" }] }]);
    user([{ type: "tool_result", tool_use_id: "toolu_g", content: "none", is_error: true }]);
    assistant([{ type: "tool_use", id: "toolu_s", name: "Skill", input: { skill: "recap" } }]);
    user([{ type: "tool_result", tool_use_id: "toolu_s", content: "Launching skill: recap" }]);
    user([{ type: "text", text: "Base directory for this skill: /s\\n\\nDo the recap" }], { isSynthetic: true });
    user([{ type: "text", text: "<system-reminder>noise</system-reminder>" }]);
    assistant([{ type: "thinking", thinking: "hm" }, { type: "text", text: " Done." }]);
    out({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 900 } });
    result("Reading now. Done.");
  } else if (text.startsWith("agent")) {
    init();
    assistant([{ type: "tool_use", id: "toolu_t", name: "Task", input: { subagent_type: "explorer", description: "look" } }]);
    const child = { parent_tool_use_id: "toolu_t" };
    out({ type: "assistant", ...child, message: { content: [{ type: "text", text: "looking" }] } });
    out({ type: "assistant", ...child, message: { content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "ls" } }] } });
    await sleep(400);
    out({ type: "user", ...child, message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "a b\\nc" }] } });
    await sleep(400);
    user([{ type: "tool_result", tool_use_id: "toolu_t", content: "found it" }]);
    say("The agent found it.");
    result("The agent found it.");
  } else if (text.startsWith("crash")) {
    init(); say("half");
    await sleep(100);
    process.exit(3);
  } else if (text.startsWith("bye")) {
    answer("bye");
    await sleep(100);
    process.exit(0);
  } else if (text.includes("lost") && resumed) {
    process.stderr.write("No conversation found with session ID abc\\n");
    await sleep(100);
    process.exit(1);
  } else if (text.startsWith("slow")) {
    init(); say("partial-answer");
    await sleep(2500);
    result("final-answer");
  } else if (text.startsWith("ask")) {
    init();
    assistant([{ type: "tool_use", id: "toolu_ask", name: "mcp__topics__ask_user_question", input: { questions: [{ question: "Q?", class: "decision" }] } }]);
    asking = true;
  } else if (text.startsWith("compact")) {
    init();
    out({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 1000 } });
    result("", { num_turns: 0 });
  } else if (text.startsWith("/recap")) {
    init();
    assistant([{ type: "text", text: "local answer" }], { model: "<synthetic>" });
    result("local answer", { num_turns: 0, total_cost_usd: 0 });
  } else if (text.startsWith("fail")) {
    init();
    result("boom", { is_error: true, subtype: "error_during_execution" });
  } else if (text.startsWith("monitor")) {
    answer("armed");
    await sleep(600);
    init(); say("woken up"); result("woken up");
  } else if (text.startsWith("limit")) {
    init();
    process.stderr.write("API error 429 rate_limit\\n");
  } else if (text.startsWith("background")) {
    init();
    assistant([{ type: "tool_use", id: "toolu_bg", name: "Bash", input: { command: "serve", run_in_background: true } }]);
    out({ type: "system", subtype: "task_started", task_id: "bg1", tool_use_id: "toolu_bg", description: "serve the app" });
    out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg1", task_type: "local_bash", description: "serve the app" }] });
    user([{ type: "tool_result", tool_use_id: "toolu_bg", content: "Command running in background" }]);
    result("started");
  } else if (text.startsWith("idle")) {
    result("waiting for message");
    answer("after the sentinel");
  } else {
    answer("got: " + text.slice(-60));
  }
}
let pending = "";
let chain = Promise.resolve();
process.stdin.on("data", (chunk) => {
  pending += chunk.toString();
  let nl;
  while ((nl = pending.indexOf("\\n")) >= 0) {
    const line = pending.slice(0, nl);
    pending = pending.slice(nl + 1);
    if (!line) continue;
    log({ stdin: line });
    const content = JSON.parse(line).message.content;
    if (asking && Array.isArray(content) && content[0]?.type === "tool_result") {
      asking = false;
      user(content);
      say("answered " + content[0].content[0].text);
      result("answered");
      continue;
    }
    const text = typeof content === "string" ? content : content.map((b) => b.text ?? "").join("\\n");
    chain = chain.then(() => handle(text));
  }
});
process.stdin.on("end", () => process.exit(0));
`;

type Call = { tag: string; method: string; args: unknown[] };

/** One provider under test: its process, its data and what it said. */
class Side {
  readonly dir: string;
  calls: Call[] = [];
  host: { host: string; value: any }[] = [];
  private child!: ReturnType<Side["spawn"]>;
  private waiting = new Map<number, (v: any) => void>();
  private seq = 0;
  private daemon: ReturnType<typeof Bun.spawn> | null = null;
  given: Record<string, unknown> = {};

  constructor(readonly bridge: boolean, readonly cliPath?: string) {
    this.dir = join(root, `rust-${bridge ? "daemon" : "direct"}${cliPath ? "-nocli" : ""}`);
    for (const d of ["data", "cli", "store", "workspace", "home"]) mkdirSync(join(this.dir, d), { recursive: true });
    const cli = join(this.dir, "cli", "claude");
    writeFileSync(cli, FAKE_CLI);
    chmodSync(cli, 0o755);
  }

  private env(): Record<string, string> {
    return {
      ...agentEnv(),
      DATA_DIR: join(this.dir, "data"),
      TOPICS_DATA_DIR: join(this.dir, "data"),
      TOPICS_AI_BRIDGE: this.bridge ? "1" : "0",
      TOPICS_AI_BRIDGE_SOCKET: join(this.dir, "s.sock"),
      TOPICS_CLAUDE_CLI_PATH: this.cliPath ?? join(this.dir, "cli", "claude"),
      TOPICS_STREAM_LAG_PROBE_MS: "600000",
    };
  }

  get dbPath(): string {
    const data = join(this.dir, "data");
    const name = readdirSync(data).find((f) => f.endsWith(".db"));
    return join(data, name ?? "topics.db");
  }

  private spawn() {
    return Bun.spawn([BINARY], { stdin: "pipe", stdout: "pipe", stderr: Bun.file(join(this.dir, `driver-${this.seq}.log`)), env: this.env(), cwd: REPO });
  }

  private listen(child: ReturnType<Side["spawn"]>): void {
    void (async () => {
      let pending = "";
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        pending += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, nl);
          pending = pending.slice(nl + 1);
          let msg: any;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.method) this.calls.push(msg);
          else if (msg.host) this.host.push(msg);
          else if ("reply" in msg) { this.waiting.get(msg.reply)?.(msg.value); this.waiting.delete(msg.reply); }
        }
      }
    })();
  }

  private daemonCmd(): string[] {
    return [RUST_DAEMON];
  }

  async startDaemon(): Promise<void> {
    if (!this.bridge) return;
    const socket = join(this.dir, "s.sock");
    this.daemon = Bun.spawn(
      [...this.daemonCmd(), "--socket", socket, "--store-dir", join(this.dir, "store"), "--parent-pid", String(process.pid)],
      { stdout: "ignore", stderr: Bun.file(join(this.dir, "daemon.log")), env: this.env() },
    );
    await until(() => existsSync(socket), 8000);
  }

  clocks: { watchdogMs?: number; inactivityMs?: number; lifetimeMs?: number } = {};

  async boot(given: Record<string, unknown>): Promise<void> {
    this.given = given;
    this.child = this.spawn();
    this.listen(this.child);
    await this.ask("init", {
      workspace: join(this.dir, "workspace"),
      ...this.clocks,
      ...given,
      db: this.dbPath, bridge: this.bridge, socket: join(this.dir, "s.sock"), store: join(this.dir, "store"), daemonCmd: this.daemonCmd(), appRoot: REPO,
    });
  }

  ask(op: string, req: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.seq;
    return new Promise((res) => {
      this.waiting.set(id, res);
      this.child.stdin.write(JSON.stringify({ ...req, id, op }) + "\n");
      this.child.stdin.flush();
    });
  }

  send(name: string, text: string, tag: string, options: Record<string, unknown> = {}): Promise<any> {
    return this.ask("send", { key: `topic:${name}`, text, tag, options });
  }

  /** The server process dies: nothing is stopped or told. */
  async restart(): Promise<void> {
    this.child.kill(9);
    await this.child.exited;
    this.waiting.clear();
    await this.boot(this.given);
  }

  of(tag: string): Call[] {
    return this.calls.filter((c) => c.tag === tag);
  }

  saw(tag: string, method: string, ms = 8000): Promise<void> {
    return until(() => this.calls.some((c) => c.tag === tag && c.method === method), ms, `${tag} ${method}`);
  }

  ended(tag: string): Promise<void> {
    return until(() => this.calls.some((c) => c.tag === tag && ["onDone", "onError", "onAborted"].includes(c.method)), 10000, `${tag} end`);
  }

  /** The daemon dies under a live child; the client starts another one. */
  async killDaemon(): Promise<void> {
    this.daemon?.kill(9);
    await this.daemon?.exited;
  }

  async close(): Promise<void> {
    this.child?.kill(9);
    // A daemon the client respawned is nobody's child here.
    try { process.kill(Number(readFileSync(join(this.dir, "s.pid"), "utf8").trim()), "SIGTERM"); } catch { /* none */ }
    this.daemon?.kill("SIGTERM");
    await this.daemon?.exited;
  }

  private scrub(value: unknown): unknown {
    const text = JSON.stringify(value ?? null)
      .replaceAll(this.dir, "<side>")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-(?!000000000001)[0-9a-f]{12}/g, "<uuid>");
    return JSON.parse(text);
  }

  /** What the CLI received for one session: every argv and stdin line. */
  cli(name: string): unknown[] {
    const file = join(this.dir, "cli", `log-topic_${name}.ndjson`);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").trim().split("\n").map((l) => {
      const o = JSON.parse(l);
      return this.scrub(o.stdin ? { stdin: JSON.parse(o.stdin) } : o);
    });
  }

  rows(name: string): unknown[] {
    const db = new Database(this.dbPath);
    const rows = db.query("SELECT session_key, claude_session_id, phase, jsonl_path, import_offset, rev FROM claude_code_sessions WHERE session_key = ?").all(`topic:${name}`);
    db.close();
    return rows.map((r) => this.scrub(r));
  }

  /** A CLI session row hangs off a topic. */
  seed(name: string): void {
    const db = new Database(this.dbPath);
    const now = new Date().toISOString();
    db.query("INSERT OR IGNORE INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?,?,?,?,?,?)")
      .run(`t-${name}`, name, name, `topic:${name}`, now, now);
    db.close();
  }

  /** The id the next spawn would `--resume`. */
  sessionId(name: string): string | null {
    const db = new Database(this.dbPath);
    const row = db.query("SELECT claude_session_id AS id FROM claude_code_sessions WHERE session_key = ?").get(`topic:${name}`) as { id: string } | null;
    db.close();
    return row?.id ?? null;
  }

  said(tag: string): unknown[] {
    return this.of(tag).map((c) => this.scrub([c.method, c.args]));
  }

  observed(name: string): unknown[] {
    return this.host.filter((h) => JSON.stringify(h.value).includes(`topic:${name}"`)).map((h) => this.scrub(h));
  }
}

async function until(pred: () => boolean | Promise<boolean>, ms: number, what = "condition"): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

/** Runs one scenario and holds everything Rust did to what Bun did. */
async function parity(
  side: Side,
  name: string,
  tags: string[],
  scenario: (side: Side) => Promise<unknown>,
  opts: { cli?: boolean; observed?: boolean } = {},
): Promise<{ calls: unknown[][]; answers: unknown }> {
  side.seed(name);
  const answered = await scenario(side);
  await Bun.sleep(150);
  // The session ids differ by construction: compared by shape.
  const shape = JSON.stringify(side.cli(name)).replaceAll(side.sessionId(name) ?? "<none>", "<uuid>");
  const rust = JSON.parse(JSON.stringify({
    answers: answered ?? null,
    calls: tags.map((t) => side.said(t)),
    cli: opts.cli === false ? null : shape,
    rows: side.rows(name),
    observed: opts.observed === false ? null : side.observed(name),
  }));
  const bun = cases.take<typeof rust>(`${side.bridge ? "daemon" : "direct"} ${name}`);
  expect(rust.answers).toEqual(bun.answers);
  for (const [i, tag] of tags.entries()) expect({ tag, calls: rust.calls[i] }).toEqual({ tag, calls: bun.calls[i] });
  expect(rust.cli).toEqual(bun.cli);
  expect(rust.rows).toEqual(bun.rows);
  expect(rust.observed).toEqual(bun.observed);
  return { calls: bun.calls, answers: bun.answers };
}

const methods = (calls: unknown[]) => (calls as [string][]).map((c) => c[0]);

async function makeSide(bridge: boolean, cliPath?: string): Promise<Side> {
  const side = new Side(bridge, cliPath);
  await side.startDaemon();
  // What Bun handed its provider; the environment is this run's.
  const given = cases.take<Record<string, unknown>>(`given ${bridge ? "daemon" : "direct"}`);
  // The driver reads a database with the real schema.
  const db = migratedDatabase(join(side.dir, "data", "topics.db"));
  db.run("PRAGMA journal_mode = WAL");
  db.close();
  await side.boot({ ...given, env: agentEnv() });
  return side;
}

beforeAll(() => {
  for (const bin of [BINARY, RUST_DAEMON]) if (!existsSync(bin)) throw new Error(`build first: ${bin}`);
  mkdirSync(join(root, "home"), { recursive: true });
});

afterAll(() => {
  if (!process.env.PARITY_KEEP) rmSync(root, { recursive: true, force: true });
  else console.log("kept", root);
});

const MODES: [string, boolean][] = [
  ["direct child", false],
  ["through the Rust daemon", true],
];

for (const [mode, bridge] of MODES) {
  describe(`engine parity, ${mode}`, () => {
    let side: Side;
    beforeAll(async () => { side = await makeSide(bridge); }, 40000);
    afterAll(async () => { await side?.close(); });

    const turn = async (s: Side, name: string, text: string, tag: string, options?: Record<string, unknown>) => {
      const sent = await s.send(name, text, tag, options);
      await s.ended(tag);
      return sent;
    };

    test("two turns on one child", async () => {
      const { calls } = await parity(side, "hello", ["h1", "h2"], async (s) => [await turn(s, "hello", "hello", "h1"), await turn(s, "hello", "hello again", "h2")]);
      expect(methods(calls[0])).toContain("onDone");
    }, 30000);

    test("partials, tools, a skill, usage and a compaction", async () => {
      const { calls } = await parity(side, "tools", ["t"], (s) => turn(s, "tools", "tools please", "t"));
      expect(methods(calls[0])).toEqual(expect.arrayContaining(["onToolArgsUpdate", "onToolUsage", "onCompaction", "onThinkingStart"]));
    }, 30000);

    test("a sub-agent's actions", async () => {
      const { calls } = await parity(side, "agent", ["a"], (s) => turn(s, "agent", "agent go", "a"));
      expect(methods(calls[0])).toContain("onSubAgentUpdate");
    }, 30000);

    test("a command answer, an empty compaction, an error result, the sentinel", async () => {
      await parity(side, "misc", ["c", "k", "f", "i"], async (s) => [
        await turn(s, "misc", "/recap", "c"),
        await turn(s, "misc", "compact now", "k"),
        await turn(s, "misc", "fail now", "f"),
        await turn(s, "misc", "idle now", "i"),
      ]);
    }, 30000);

    test("stop, then a message at once", async () => {
      const { calls } = await parity(side, "abort", ["w", "n"], async (s) => {
        const first = s.send("abort", "work", "w");
        await s.saw("w", "onToolStart");
        await s.ask("abort", { key: "topic:abort" });
        await Bun.sleep(20);
        const second = s.send("abort", "are you there", "n");
        const answers = [await first, await second];
        await s.ended("n");
        return answers;
      });
      expect(methods(calls[0]).at(-1)).toBe("onAborted");
      expect(methods(calls[1])).toContain("onDone");
    }, 30000);

    test("a message queued behind a turn, then one stopped while queued", async () => {
      await parity(side, "queue", ["q1", "q2", "q3"], async (s) => {
        const first = s.send("queue", "work", "q1");
        await s.saw("q1", "onToolStart");
        const second = s.send("queue", "second", "q2");
        await Bun.sleep(100);
        await s.ask("abort", { key: "topic:queue" });
        const answers = [await first, await second];
        answers.push(await turn(s, "queue", "third", "q3"));
        return answers;
      });
    }, 30000);

    test("the CLI crashes mid-turn, the next send resumes", async () => {
      const { calls } = await parity(side, "crash", ["c", "n"], async (s) => [await turn(s, "crash", "crash now", "c"), await turn(s, "crash", "and now", "n")]);
      expect(calls[0]).toContainEqual(["onError", ["Process exited with code 3"]]);
    }, 30000);

    test("a lost --resume respawns fresh and resends with the recap and the fallback text", async () => {
      side.seed("lost");
      const db = new Database(side.dbPath);
      const now = new Date().toISOString();
      const add = db.query("INSERT INTO messages (id, session_key, role, content, parent_id, timestamp) VALUES (?, 'topic:lost', ?, ?, ?, ?)");
      add.run("m1", "user", "first question", null, now);
      add.run("m2", "assistant", "first answer", "m1", now);
      add.run("m3", "user", "the new one", "m2", now);
      db.close();
      // Bun's shared handoff had nothing to add on these rows.
      expect(cases.take(`handoff ${bridge}`)).toBeNull();
      const { calls } = await parity(side, "lost", ["b", "l"], async (s) => [
        await turn(s, "lost", "bye", "b"),
        await Bun.sleep(300),
        await turn(s, "lost", "lost thread", "l", { resetFallbackContent: "the whole lost message" }),
      ]);
      expect(methods(calls[1])).toContain("onDone");
      expect(JSON.stringify(side.cli("lost"))).toContain("conversation_recap");
    }, 30000);

    test("reset starts a new session", async () => {
      await parity(side, "reset", ["r1", "r2"], async (s) => {
        await turn(s, "reset", "hello", "r1");
        await s.ask("reset", { key: "topic:reset" });
        return turn(s, "reset", "hello after clear", "r2");
      });
    }, 30000);

    test("a question, answered", async () => {
      const { calls } = await parity(side, "ask", ["q"], async (s) => {
        const sent = s.send("ask", "ask me", "q");
        await s.saw("q", "onUserInputRequired");
        const wrong = await s.ask("resume", { key: "topic:ask", tool: "nope", response: { kind: "raw", text: "x" } });
        const right = await s.ask("resume", { key: "topic:ask", tool: "toolu_ask", response: { kind: "questions", answers: { "Q?": "yes" } } });
        await s.ended("q");
        return [await sent, wrong, right];
      });
      expect(methods(calls[0])).toContain("onDone");
    }, 30000);

    test("a turn the CLI opens by itself is adopted", async () => {
      const { calls } = await parity(side, "wake", ["m", "woken:topic:wake"], async (s) => {
        await turn(s, "wake", "monitor this", "m");
        await s.ended("woken:topic:wake");
      });
      expect(methods(calls[1])).toContain("onDone");
    }, 30000);

    test("a handler registered before the send", async () => {
      await parity(side, "register", ["g1", "g2"], async (s) => {
        await turn(s, "register", "hello", "g1");
        await s.ask("register", { key: "topic:register", tag: "g2" });
        return turn(s, "register", "hello again", "g2");
      });
    }, 30000);

    test("background work holds a config change", async () => {
      const { answers } = await parity(side, "background", ["bg", "bg2"], async (s) => {
        await turn(s, "background", "background please", "bg");
        const state = await s.ask("background", { key: "topic:background" });
        const refresh = await s.ask("refresh", { key: "topic:background" });
        await turn(s, "background", "still there", "bg2");
        await s.ask("reset", { key: "topic:background" });
        return [state, refresh, await s.ask("background", { key: "topic:background" }), await s.ask("refresh", { key: "topic:background" })];
      });
      expect(answers).toEqual([{ has: true, state: "running", tasks: [["local_bash", "serve the app"]] }, "deferred-background", { has: false, state: "none", tasks: null }, "none"]);
    }, 30000);

    test("a rate limit on stderr ends the turn after the grace", async () => {
      const { calls } = await parity(side, "limit", ["rl"], (s) => turn(s, "limit", "limit me", "rl"));
      expect(calls[0]).toContainEqual(["onError", ["Rate limited. Please try again later."]]);
    }, 40000);

    test("the watchdog closes a silent turn", async () => {
      side.clocks = { watchdogMs: 800 };
      await side.restart();
      try {
        const { calls } = await parity(side, "watchdog", ["wd", "wd2"], async (s) => {
          await turn(s, "watchdog", "work", "wd");
          await Bun.sleep(400);
          return turn(s, "watchdog", "hello", "wd2");
        });
        expect(methods(calls[0]).at(-1)).toBe("onAborted");
      } finally {
        side.clocks = {};
        await side.restart();
      }
    }, 30000);

    const clocked = async (clocks: Side["clocks"], run: () => Promise<void>) => {
      side.clocks = clocks;
      await side.restart();
      try {
        await run();
      } finally {
        side.clocks = {};
        await side.restart();
      }
    };

    test("the idle reaper closes a quiet child, not one with background work", async () => {
      await clocked({ inactivityMs: 500 }, async () => {
        await parity(side, "reaped", ["i1", "i2"], async (s) => {
          await turn(s, "reaped", "hello", "i1");
          await Bun.sleep(1200);
          return turn(s, "reaped", "hello again", "i2");
        });
        expect(JSON.stringify(side.observed("reaped"))).toContain("reaper");
        await parity(side, "kept", ["i3", "i4"], async (s) => {
          await turn(s, "kept", "background please", "i3");
          await Bun.sleep(1200);
          const state = await s.ask("background", { key: "topic:kept" });
          await turn(s, "kept", "hello again", "i4");
          return state.state;
        });
      });
    }, 40000);

    test("the lifetime cap closes a child between turns", async () => {
      await clocked({ lifetimeMs: 1000 }, async () => {
        await parity(side, "capped", ["l1", "l2"], async (s) => {
          await turn(s, "capped", "hello", "l1");
          await Bun.sleep(1600);
          return turn(s, "capped", "hello again", "l2");
        });
        expect(JSON.stringify(side.observed("capped"))).toContain("lifetime-cap");
      });
    }, 40000);

    test("/clear under a turn in flight ends it and the queued one", async () => {
      const { calls } = await parity(side, "cleared", ["x1", "x2", "x3"], async (s) => {
        const first = s.send("cleared", "work", "x1");
        await s.saw("x1", "onToolStart");
        const second = s.send("cleared", "queued", "x2");
        await Bun.sleep(100);
        await s.ask("reset", { key: "topic:cleared" });
        const answers = [await first, await second];
        answers.push(await turn(s, "cleared", "after", "x3"));
        return answers;
      });
      expect(methods(calls[0]).at(-1)).toBe("onAborted");
    }, 30000);

    test("a command sent with its context apart", async () => {
      await parity(side, "slash", ["sl"], (s) => turn(s, "slash", "/recap now", "sl", { slashContext: "<context>\nX\n</context>" }));
      expect(JSON.stringify(side.cli("slash"))).toContain('"text":"/recap now"');
    }, 30000);

    test("stop() with a turn in flight", async () => {
      await parity(side, "stop", ["s"], async (s) => {
        void s.send("stop", "work", "s");
        await s.saw("s", "onToolStart");
        await s.ask("stop");
        await Bun.sleep(200);
        // A new provider for the tests that follow.
        await s.restart();
      }, { observed: false });
    }, 30000);

    if (!bridge) return;

    test("restart mid-generation: the live turn is adopted", async () => {
      const { answers } = await parity(side, "midgen", ["b"], async (s) => {
        void s.send("midgen", "slow", "a1", { rowId: "row-1" });
        await s.saw("a1", "onTextDelta");
        await s.restart();
        const live = await s.ask("live", { key: "topic:midgen" });
        const probe = await s.ask("probe", { key: "topic:midgen" });
        const outcome = await s.ask("reattach", { key: "topic:midgen", tag: "b", rowId: "row-1" });
        await s.ended("b");
        return [live, probe, outcome];
      }, { observed: false });
      expect(answers).toEqual([true, "open", "live"]);
    }, 30000);

    test("restart after the turn completed while down: replayed, not re-run", async () => {
      const { answers, calls } = await parity(side, "done", ["b", "n"], async (s) => {
        void s.send("done", "slow", "a2", { rowId: "row-2" });
        await s.saw("a2", "onTextDelta");
        await s.restart();
        await Bun.sleep(3200);
        const probe = await s.ask("probe", { key: "topic:done" });
        const outcome = await s.ask("reattach", { key: "topic:done", tag: "b", rowId: "row-2" });
        // The child is still there for the next message.
        await turn(s, "done", "next one", "n");
        return [probe, outcome];
      }, { observed: false });
      expect(answers).toEqual(["idle", "completed"]);
      expect(JSON.stringify(calls[0])).toContain("final-answer");
    }, 40000);

    test("restart on a question: shown again, answered", async () => {
      const { answers } = await parity(side, "parked", ["b"], async (s) => {
        void s.send("parked", "ask me", "a3", { rowId: "row-3" });
        await s.saw("a3", "onUserInputRequired");
        await s.restart();
        const probe = await s.ask("probe", { key: "topic:parked" });
        const outcome = s.ask("reattach", { key: "topic:parked", tag: "b", rowId: "row-3" });
        await s.saw("b", "onUserInputRequired");
        await Bun.sleep(200);
        await s.ask("resume", { key: "topic:parked", tool: "toolu_ask", response: { kind: "raw", text: "go" } });
        await s.ended("b");
        return [probe, await outcome];
      }, { observed: false });
      expect(answers).toEqual(["open", "awaiting-input"]);
    }, 30000);

    test("restart, then Stop on the adopted turn", async () => {
      const { calls } = await parity(side, "stopadopted", ["b"], async (s) => {
        void s.send("stopadopted", "work", "a4", { rowId: "row-4" });
        await s.saw("a4", "onToolStart");
        await s.restart();
        const outcome = s.ask("reattach", { key: "topic:stopadopted", tag: "b", rowId: "row-4" });
        await s.saw("b", "onToolStart");
        await Bun.sleep(200);
        await s.ask("abort", { key: "topic:stopadopted" });
        await Bun.sleep(600);
        return outcome;
      }, { observed: false });
      // Bun tells a stopped adopted turn twice: reproduced.
      expect(methods(calls[0]).slice(-2)).toEqual(["onAborted", "onError"]);
    }, 30000);

    test("a resync of a live turn repeats nothing", async () => {
      const { answers, calls } = await parity(side, "resync", ["y"], async (s) => {
        const sent = s.send("resync", "slow", "y");
        await s.saw("y", "onTextDelta");
        const ok = [await s.ask("resync", { key: "topic:resync" }), await s.ask("resync", { key: "topic:resync" })];
        await s.ended("y");
        return [...ok, await sent, await s.ask("resync", { key: "topic:no-such" })];
      });
      expect(answers).toEqual([true, true, { notSent: false }, false]);
      expect(methods(calls[0]).filter((m) => m === "onTextDelta")).toHaveLength(1);
    }, 30000);

    test("a parked probe is adopted without a second scan", async () => {
      const { answers } = await parity(side, "park", ["p"], async (s) => {
        void s.send("park", "slow", "a5", { rowId: "row-5" });
        await s.saw("a5", "onTextDelta");
        await s.restart();
        const probes = [await s.ask("probe", { key: "topic:park", park: true }), await s.ask("probe", { key: "topic:park" })];
        const outcome = await s.ask("reattach", { key: "topic:park", tag: "p", rowId: "row-5" });
        await s.ended("p");
        return [...probes, outcome];
      }, { observed: false });
      expect(answers).toEqual(["open", "open", "live"]);
    }, 30000);

    test("a send after a restart adopts the live child and hears it", async () => {
      const { calls } = await parity(side, "resumed", ["s1", "s2"], async (s) => {
        await turn(s, "resumed", "hello", "s1");
        await s.restart();
        return turn(s, "resumed", "hello again", "s2");
      }, { observed: false });
      expect(methods(calls[1])).toContain("onDone");
    }, 30000);

    test("nothing to adopt: an unknown session, and an idle child", async () => {
      const { answers } = await parity(side, "idle", ["u", "i"], async (s) => {
        const unknown = await s.ask("reattach", { key: "topic:never-seen", tag: "u" });
        await turn(s, "idle", "hello", "h-idle");
        await s.restart();
        const probe = await s.ask("probe", { key: "topic:idle" });
        const outcome = await s.ask("reattach", { key: "topic:idle", tag: "i" });
        return [unknown, probe, outcome];
      }, { observed: false });
      expect(answers).toEqual(["dead", "idle", "completed"]);
    }, 30000);

    test("the daemon dies under a turn: the client reconnects and the turn ends broker-died", async () => {
      const { calls } = await parity(side, "brokerdied", ["bd", "bd2"], async (s) => {
        const sent = s.send("brokerdied", "work", "bd");
        await s.saw("bd", "onToolStart");
        await s.killDaemon();
        await s.ended("bd");
        await sent;
        return turn(s, "brokerdied", "hello", "bd2");
      }, { observed: false });
      expect(calls[0]).toContainEqual(["onAborted", [{ turnEnd: { end: "error", cause: "broker-died" } }]]);
      expect(methods(calls[1])).toContain("onDone");
    }, 40000);
  });
}

describe("engine parity, no CLI to run", () => {
  test("the spawn error reaches the handler", async () => {
    const side = await makeSide(false, "/nonexistent/claude");
    try {
      await parity(side, "nocli", ["x"], async (s) => {
        const sent = await s.send("nocli", "hello", "x");
        await s.ended("x");
        return sent;
      }, { cli: false });
    } finally {
      await side.close();
    }
  }, 40000);
});
