/**
 * @covers RUSTSRV-05
 * The `engine` area of the Rust port against Bun's `ClaudeCodeProvider`: both
 * run the same scenarios against the same scripted fake CLI, directly and
 * through the real ai-bridge daemon, and the handler calls, the argv and stdin
 * the CLI received and the `claude_code_sessions` rows are compared. A restart
 * kills the driver process: the daemon and its children survive it.
 *
 *   cargo build --manifest-path native/server-claude-code/Cargo.toml --bin driver_engine --bin topics-ai-bridge
 *   bun test ./native/server-claude-code/parity-engine.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../..");
const BINARY = join(import.meta.dir, "target", process.env.PARITY_PROFILE ?? "debug", "driver_engine");
const RUST_DAEMON = join(import.meta.dir, "target", process.env.PARITY_PROFILE ?? "debug", "topics-ai-bridge");
type Daemon = "script" | "rust";
const root = mkdtempSync(join(process.env.PARITY_ROOT ?? tmpdir(), "pe-"));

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
    assistant([{ type: "tool_use", id: "toolu_ask", name: "mcp__topics__ask_user_question", input: { questions: [{ question: "Q?" }] } }]);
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

const BUN_DRIVER = `
const REPO = ${JSON.stringify(REPO)};
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
console.log = console.warn = console.error = (...a) => process.stderr.write(a.join(" ") + "\\n");
const { initDatabase } = await import(REPO + "/scripts/lib/db/db");
initDatabase(REPO);
const { ClaudeCodeProvider } = await import(REPO + "/server/providers/claude-code");
const METHODS = ["onTextDelta", "onThinkingDelta", "onThinkingStart", "onThinkingEnd", "onToolStart", "onToolResult", "onToolArgsUpdate",
  "onToolActivity", "onSubAgentUpdate", "onUserInputRequired", "onDone", "onError", "onAborted", "onCompaction", "onContextSize",
  "onCallUsage", "onToolUsage", "onCommandAnswer", "onRetry"];
const sink = (tag) => Object.fromEntries(METHODS.map((method) => [method, (...args) => send({ tag, method, args })]));
const host = (name, value) => send({ host: name, value });
let provider;
ClaudeCodeProvider.observeWokenTurns((key, events) => {
  host("woken", [key, events.length]);
  provider.adoptWokenTurn(key, sink("woken:" + key));
  return true;
});
ClaudeCodeProvider.observeTurnReleased((key) => host("released", key));
ClaudeCodeProvider.observeProcessEnded((key, cause, byPerson) => host("ended", [key, cause, byPerson]));

async function given() {
  const { PERMISSION_PROMPT_TOOL, permissionModeForAutonomy } = await import(REPO + "/server/lib/autonomy-mode");
  const hooks = await import(REPO + "/server/lib/topics-hook-script");
  const settings = await import(REPO + "/scripts/lib/topics-hooks");
  const prompt = await import(REPO + "/server/lib/topics-agent-prompt");
  const { PARTIAL_ARGS_EMIT_MS } = await import(REPO + "/server/providers/partial-tool-input");
  const { topicsHome } = await import(REPO + "/scripts/lib/state/daemon-state");
  const { agentBaseEnv } = await import(REPO + "/server/lib/agent-env");
  const { ASK_TRANSPORT_CEILING_MS } = await import(REPO + "/server/lib/ask-user-bridge");
  return {
    permissionPromptTool: PERMISSION_PROMPT_TOOL,
    permissionModes: Object.fromEntries(["ask", "auto-apply", "yolo"].map((a) => [a, permissionModeForAutonomy(a)])),
    hookScriptPath: hooks.hookScriptPath(), worktreeHookPath: hooks.sessionWorktreeHookPath(), delegationHookPath: hooks.delegationHookPath(),
    topicsHooks: settings.topicsHooksSettings(hooks.hookScriptPath()).hooks,
    worktreeHooks: settings.topicsWorktreeHooksSettings(hooks.sessionWorktreeHookPath()).hooks,
    systemPrompt: prompt.topicsAgentSystemPrompt(undefined, undefined, false, true, true),
    effort: prompt.resolveClaudeEffort(), mcpOutputTokens: prompt.resolveMcpOutputTokens(),
    partialArgsEmitMs: PARTIAL_ARGS_EMIT_MS, topicsHome: topicsHome(), env: agentBaseEnv(), askCeilingMs: ASK_TRANSPORT_CEILING_MS,
  };
}

async function run(req) {
  const { op, key, tag } = req;
  if (op === "given") return given();
  if (op === "init") {
    provider = new ClaudeCodeProvider({ type: "claude-code", defaultWorkspace: req.workspace });
    if (req.watchdogMs) provider.turnWatchdogMs = req.watchdogMs;
    // The clocks Bun's own tests shrink through the same private methods.
    if (req.inactivityMs) {
      const arm = provider.resetInactivityTimer.bind(provider);
      provider.resetInactivityTimer = (key, pp) => arm(key, pp, { ms: req.inactivityMs });
    }
    if (req.lifetimeMs) {
      const arm = provider.armLifetime.bind(provider);
      provider.armLifetime = (pp, key, o = {}) => arm(pp, key, { ms: req.lifetimeMs, rearmMs: 100, ...o });
    }
    provider.start();
    return null;
  }
  if (op === "send") {
    try { return { notSent: !!(await provider.sendChat(key, req.text, sink(tag), req.options)).notSent }; }
    catch (e) { return { error: e.message }; }
  }
  if (op === "abort") { await provider.abort(key, undefined, "user"); return null; }
  if (op === "reset") { await provider.resetSession(key); return null; }
  if (op === "resume") {
    try { await provider.resumeWithToolResponse(key, req.tool, req.response); return null; }
    catch (e) { return { error: e.message }; }
  }
  if (op === "reattach") return provider.reattach(key, sink(tag), { rowId: req.rowId });
  if (op === "probe") return provider.brokerTurnState(key, { park: !!req.park });
  if (op === "register") { provider.registerStreamHandler(key, undefined, sink(tag)); return null; }
  if (op === "resync") return provider.resyncStream(key);
  if (op === "refresh") return provider.refreshSessionConfig(key, []);
  if (op === "background") {
    const detail = provider.backgroundWorkDetail(key);
    return { has: provider.hasBackgroundWork(key), state: provider.backgroundState(key), tasks: detail?.tasks.map((t) => [t.type, t.description]) ?? null };
  }
  if (op === "live") return provider.hasLiveSession(key);
  if (op === "alive") return provider.isTurnProcessAlive(key);
  if (op === "handoff") return (await import(REPO + "/server/providers/handoff")).handoffFromStore(key) ?? null;
  if (op === "stop") { await provider.stop(); return null; }
}
let pending = "";
for await (const chunk of Bun.stdin.stream()) {
  pending += new TextDecoder().decode(chunk);
  let nl;
  while ((nl = pending.indexOf("\\n")) >= 0) {
    const req = JSON.parse(pending.slice(0, nl));
    pending = pending.slice(nl + 1);
    void run(req).then((value) => send({ reply: req.id, value: value ?? null }), (e) => send({ reply: req.id, value: { thrown: e.message } }));
  }
}
process.exit(0);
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

  constructor(readonly kind: "bun" | "rust", readonly bridge: boolean, readonly cliPath?: string, readonly daemonKind: Daemon = "script") {
    this.dir = join(root, `${kind}-${bridge ? daemonKind : "direct"}${cliPath ? "-nocli" : ""}`);
    for (const d of ["data", "cli", "store", "workspace", "home"]) mkdirSync(join(this.dir, d), { recursive: true });
    const cli = join(this.dir, "cli", "claude");
    writeFileSync(cli, FAKE_CLI);
    chmodSync(cli, 0o755);
    writeFileSync(join(this.dir, "bun-driver.ts"), BUN_DRIVER);
  }

  private env(): Record<string, string> {
    return {
      ...(process.env as Record<string, string>),
      HOME: join(root, "home"),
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
    const cmd = this.kind === "bun" ? [process.execPath, join(this.dir, "bun-driver.ts")] : [BINARY];
    return Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: Bun.file(join(this.dir, `driver-${this.seq}.log`)), env: this.env(), cwd: REPO });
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
    return this.daemonKind === "rust" ? [RUST_DAEMON] : [process.execPath, join(REPO, "server/ai-bridge.mjs")];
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
      ...(this.kind === "rust" ? { ...given, db: this.dbPath, bridge: this.bridge, socket: join(this.dir, "s.sock"), store: join(this.dir, "store"), daemonCmd: this.daemonCmd(), appRoot: REPO } : {}),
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
    return until(() => this.calls.some((c) => c.tag === tag && c.method === method), ms, `${this.kind} ${tag} ${method}`);
  }

  ended(tag: string): Promise<void> {
    return until(() => this.calls.some((c) => c.tag === tag && ["onDone", "onError", "onAborted"].includes(c.method)), 10000, `${this.kind} ${tag} end`);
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

/** Runs one scenario on both sides and compares everything they did. */
async function parity(
  sides: [Side, Side],
  name: string,
  tags: string[],
  scenario: (side: Side) => Promise<unknown>,
  opts: { cli?: boolean; observed?: boolean } = {},
): Promise<{ calls: unknown[][]; answers: unknown }> {
  const [bun, rust] = sides;
  for (const s of sides) s.seed(name);
  const [a, b] = await Promise.all(sides.map(scenario));
  await Bun.sleep(150);
  expect(b).toEqual(a);
  for (const tag of tags) expect({ tag, calls: rust.said(tag) }).toEqual({ tag, calls: bun.said(tag) });
  if (opts.cli !== false) {
    // The session ids differ by construction: compared by shape.
    const shape = (s: Side) => JSON.stringify(s.cli(name)).replaceAll(s.sessionId(name) ?? "<none>", "<uuid>");
    expect(shape(rust)).toEqual(shape(bun));
  }
  expect(rust.rows(name)).toEqual(bun.rows(name));
  if (opts.observed !== false) expect(rust.observed(name)).toEqual(bun.observed(name));
  return { calls: tags.map((t) => bun.said(t)), answers: a };
}

const methods = (calls: unknown[]) => (calls as [string][]).map((c) => c[0]);

async function makeSides(bridge: boolean, cliPath?: string, daemon: Daemon = "script"): Promise<[Side, Side]> {
  const bun = new Side("bun", bridge, cliPath, daemon);
  const rust = new Side("rust", bridge, cliPath, daemon);
  await bun.startDaemon();
  await rust.startDaemon();
  await bun.boot({});
  const given = await bun.ask("given");
  // The Rust side reads a database with Bun's schema.
  const initOnly = Bun.spawnSync([process.execPath, "-e", `const { initDatabase, closeDatabase } = await import(${JSON.stringify(join(REPO, "scripts/lib/db/db"))}); initDatabase(${JSON.stringify(REPO)}); closeDatabase();`], {
    env: { ...(process.env as Record<string, string>), DATA_DIR: join(rust.dir, "data"), TOPICS_DATA_DIR: join(rust.dir, "data") },
  });
  expect(initOnly.exitCode).toBe(0);
  await rust.boot(given);
  return [bun, rust];
}

beforeAll(() => {
  for (const bin of [BINARY, RUST_DAEMON]) if (!existsSync(bin)) throw new Error(`build first: ${bin}`);
  mkdirSync(join(root, "home"), { recursive: true });
});

afterAll(() => {
  if (!process.env.PARITY_KEEP) rmSync(root, { recursive: true, force: true });
  else console.log("kept", root);
});

const MODES: [string, boolean, Daemon][] = [
  ["direct child", false, "script"],
  ["through Bun's ai-bridge daemon", true, "script"],
  ["through the Rust daemon", true, "rust"],
];

for (const [mode, bridge, daemon] of MODES) {
  describe(`engine parity, ${mode}`, () => {
    let sides: [Side, Side];
    beforeAll(async () => { sides = await makeSides(bridge, undefined, daemon); }, 40000);
    afterAll(async () => { for (const s of sides ?? []) await s.close(); });

    const turn = async (s: Side, name: string, text: string, tag: string, options?: Record<string, unknown>) => {
      const sent = await s.send(name, text, tag, options);
      await s.ended(tag);
      return sent;
    };

    test("two turns on one child", async () => {
      const { calls } = await parity(sides, "hello", ["h1", "h2"], async (s) => [await turn(s, "hello", "hello", "h1"), await turn(s, "hello", "hello again", "h2")]);
      expect(methods(calls[0])).toContain("onDone");
    }, 30000);

    test("partials, tools, a skill, usage and a compaction", async () => {
      const { calls } = await parity(sides, "tools", ["t"], (s) => turn(s, "tools", "tools please", "t"));
      expect(methods(calls[0])).toEqual(expect.arrayContaining(["onToolArgsUpdate", "onToolUsage", "onCompaction", "onThinkingStart"]));
    }, 30000);

    test("a sub-agent's actions", async () => {
      const { calls } = await parity(sides, "agent", ["a"], (s) => turn(s, "agent", "agent go", "a"));
      expect(methods(calls[0])).toContain("onSubAgentUpdate");
    }, 30000);

    test("a command answer, an empty compaction, an error result, the sentinel", async () => {
      await parity(sides, "misc", ["c", "k", "f", "i"], async (s) => [
        await turn(s, "misc", "/recap", "c"),
        await turn(s, "misc", "compact now", "k"),
        await turn(s, "misc", "fail now", "f"),
        await turn(s, "misc", "idle now", "i"),
      ]);
    }, 30000);

    test("stop, then a message at once", async () => {
      const { calls } = await parity(sides, "abort", ["w", "n"], async (s) => {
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
      await parity(sides, "queue", ["q1", "q2", "q3"], async (s) => {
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
      const { calls } = await parity(sides, "crash", ["c", "n"], async (s) => [await turn(s, "crash", "crash now", "c"), await turn(s, "crash", "and now", "n")]);
      expect(calls[0]).toContainEqual(["onError", ["Process exited with code 3"]]);
    }, 30000);

    test("a lost --resume respawns fresh and resends with the recap and the fallback text", async () => {
      for (const s of sides) {
        s.seed("lost");
        const db = new Database(s.dbPath);
        const now = new Date().toISOString();
        const add = db.query("INSERT INTO messages (id, session_key, role, content, parent_id, timestamp) VALUES (?, 'topic:lost', ?, ?, ?, ?)");
        add.run("m1", "user", "first question", null, now);
        add.run("m2", "assistant", "first answer", "m1", now);
        add.run("m3", "user", "the new one", "m2", now);
        db.close();
      }
      // Bun's shared handoff, answered to Rust through its port.
      const handoff = await sides[0].ask("handoff", { key: "topic:lost" });
      expect(handoff).toBeNull();
      const { calls } = await parity(sides, "lost", ["b", "l"], async (s) => [
        await turn(s, "lost", "bye", "b"),
        await Bun.sleep(300),
        await turn(s, "lost", "lost thread", "l", { resetFallbackContent: "the whole lost message" }),
      ]);
      expect(methods(calls[1])).toContain("onDone");
      expect(JSON.stringify(sides[1].cli("lost"))).toContain("conversation_recap");
    }, 30000);

    test("reset starts a new session", async () => {
      await parity(sides, "reset", ["r1", "r2"], async (s) => {
        await turn(s, "reset", "hello", "r1");
        await s.ask("reset", { key: "topic:reset" });
        return turn(s, "reset", "hello after clear", "r2");
      });
    }, 30000);

    test("a question, answered", async () => {
      const { calls } = await parity(sides, "ask", ["q"], async (s) => {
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
      const { calls } = await parity(sides, "wake", ["m", "woken:topic:wake"], async (s) => {
        await turn(s, "wake", "monitor this", "m");
        await s.ended("woken:topic:wake");
      });
      expect(methods(calls[1])).toContain("onDone");
    }, 30000);

    test("a handler registered before the send", async () => {
      await parity(sides, "register", ["g1", "g2"], async (s) => {
        await turn(s, "register", "hello", "g1");
        await s.ask("register", { key: "topic:register", tag: "g2" });
        return turn(s, "register", "hello again", "g2");
      });
    }, 30000);

    test("background work holds a config change", async () => {
      const { answers } = await parity(sides, "background", ["bg", "bg2"], async (s) => {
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
      const { calls } = await parity(sides, "limit", ["rl"], (s) => turn(s, "limit", "limit me", "rl"));
      expect(calls[0]).toContainEqual(["onError", ["Rate limited. Please try again later."]]);
    }, 40000);

    test("the watchdog closes a silent turn", async () => {
      for (const s of sides) { s.clocks = { watchdogMs: 800 }; await s.restart(); }
      try {
        const { calls } = await parity(sides, "watchdog", ["wd", "wd2"], async (s) => {
          await turn(s, "watchdog", "work", "wd");
          await Bun.sleep(400);
          return turn(s, "watchdog", "hello", "wd2");
        });
        expect(methods(calls[0]).at(-1)).toBe("onAborted");
      } finally {
        for (const s of sides) { s.clocks = {}; await s.restart(); }
      }
    }, 30000);

    const clocked = async (clocks: Side["clocks"], run: () => Promise<void>) => {
      for (const s of sides) { s.clocks = clocks; await s.restart(); }
      try {
        await run();
      } finally {
        for (const s of sides) { s.clocks = {}; await s.restart(); }
      }
    };

    test("the idle reaper closes a quiet child, not one with background work", async () => {
      await clocked({ inactivityMs: 500 }, async () => {
        await parity(sides, "reaped", ["i1", "i2"], async (s) => {
          await turn(s, "reaped", "hello", "i1");
          await Bun.sleep(1200);
          return turn(s, "reaped", "hello again", "i2");
        });
        expect(JSON.stringify(sides[1].observed("reaped"))).toContain("reaper");
        await parity(sides, "kept", ["i3", "i4"], async (s) => {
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
        await parity(sides, "capped", ["l1", "l2"], async (s) => {
          await turn(s, "capped", "hello", "l1");
          await Bun.sleep(1600);
          return turn(s, "capped", "hello again", "l2");
        });
        expect(JSON.stringify(sides[1].observed("capped"))).toContain("lifetime-cap");
      });
    }, 40000);

    test("/clear under a turn in flight ends it and the queued one", async () => {
      const { calls } = await parity(sides, "cleared", ["x1", "x2", "x3"], async (s) => {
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
      await parity(sides, "slash", ["sl"], (s) => turn(s, "slash", "/recap now", "sl", { slashContext: "<context>\nX\n</context>" }));
      expect(JSON.stringify(sides[1].cli("slash"))).toContain('"text":"/recap now"');
    }, 30000);

    test("stop() with a turn in flight", async () => {
      await parity(sides, "stop", ["s"], async (s) => {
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
      const { answers } = await parity(sides, "midgen", ["b"], async (s) => {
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
      const { answers, calls } = await parity(sides, "done", ["b", "n"], async (s) => {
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
      const { answers } = await parity(sides, "parked", ["b"], async (s) => {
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
      const { calls } = await parity(sides, "stopadopted", ["b"], async (s) => {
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
      const { answers, calls } = await parity(sides, "resync", ["y"], async (s) => {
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
      const { answers } = await parity(sides, "park", ["p"], async (s) => {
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
      const { calls } = await parity(sides, "resumed", ["s1", "s2"], async (s) => {
        await turn(s, "resumed", "hello", "s1");
        await s.restart();
        return turn(s, "resumed", "hello again", "s2");
      }, { observed: false });
      expect(methods(calls[1])).toContain("onDone");
    }, 30000);

    test("nothing to adopt: an unknown session, and an idle child", async () => {
      const { answers } = await parity(sides, "idle", ["u", "i"], async (s) => {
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
      const { calls } = await parity(sides, "brokerdied", ["bd", "bd2"], async (s) => {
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
    const sides = await makeSides(false, "/nonexistent/claude");
    try {
      await parity(sides, "nocli", ["x"], async (s) => {
        const sent = await s.send("nocli", "hello", "x");
        await s.ended("x");
        return sent;
      }, { cli: false });
    } finally {
      for (const s of sides) await s.close();
    }
  }, 40000);
});
