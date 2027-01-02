/**
 * The Rust `cloud` module against what the Bun modules it translates did: every
 * operation goes to `cloud_driver.rs`, with a home, a git origin and a fake API
 * of its own. Answers, chat events and HTTP requests (method, path, headers,
 * body) must be the ones in `cloud.cases.json`, in order.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { recordedCases } from "../../recorded";
import recorded from "./ping-two-turns.json";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
setDefaultTimeout(30_000);

const WINDOWS = process.platform === "win32";
const RUST = process.env.TOPICS_CLOUD_DRIVER ?? join(import.meta.dir, "../target/release", WINDOWS ? "cloud_driver.exe" : "cloud_driver");
const SCOPES = ["user:profile", "user:sessions:claude_code"];
const HOUR = 3_600_000;

interface Req { method: string; path: string; auth: string; org: string; version: string; beta: string; type: string; body: Any }
type Reply = [status: number, body: unknown] | "drop" | undefined;
type Rules = (r: Req, api: Fake) => Reply;

/** The cloud as one side sees it: plays sessions, never leaves this process. */
class Fake {
  events: Any[] = [];
  created: Any[] = [];
  log: Req[] = [];
  constructor(readonly rules: Rules, readonly pages?: Any[][]) {}

  reply(r: Req): Exclude<Reply, undefined> {
    this.log.push(r);
    const ruled = this.rules(r, this);
    if (ruled) return ruled;
    if (r.path === "/v1/environment_providers") {
      return [200, { environments: [{ environment_id: "env_off", kind: "anthropic_cloud", state: "archived" }, { environment_id: "env_x", kind: "anthropic_cloud", state: "active" }] }];
    }
    if (r.path === "/api/oauth/profile") return [200, { organization: { uuid: `org of ${r.auth}` } }];
    if (r.path === "/v1/sessions" && r.method === "POST") return [200, { id: `session_${this.created.push(r.body)}` }];
    const session = /^\/v1\/sessions\/([^/?]+)(\/events|\/archive)?/.exec(r.path);
    if (!session) return [404, "?"];
    if (r.method === "POST") return [200, {}];
    if (!session[2]) return [200, { id: session[1], session_status: "running", title: "t" }];
    let data = this.pages?.shift() ?? [];
    if (!this.pages) {
      const after = new URL(r.path, "http://x").searchParams.get("after_id");
      data = this.events.slice(after ? this.events.findIndex((e) => e.uuid === after) + 1 : 0);
    }
    return [200, { data, has_more: Boolean(this.pages && data.some((e) => e.more)), ...(data.length ? { last_id: data.at(-1).uuid } : {}) }];
  }

  branch = () => this.created.at(-1).session_context.outcomes[0].git_info.branches[0] as string;
}

class Side {
  api = new Fake(() => undefined);
  readonly root: string;
  readonly home: string;
  readonly origin: string;
  readonly checkout: string;
  private server!: Server;
  private child!: ChildProcess;
  private waiting: Array<(line: string) => void> = [];

  constructor(base: string) {
    this.root = join(base, "rust");
    this.home = join(this.root, "home");
    this.origin = join(this.root, "origin.git");
    this.checkout = join(this.root, "checkout");
    for (const dir of [this.home, join(this.root, "tmp"), join(this.home, "keychain"), this.accounts()]) mkdirSync(dir, { recursive: true });
  }

  accounts = () => join(this.home, ".claude/account-switcher/accounts");

  async start(bin: string) {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c)).on("end", () => {
        const text = Buffer.concat(chunks).toString();
        const header = (name: string) => String(req.headers[name] ?? "");
        const reply = this.api.reply({
          method: req.method!, path: req.url!, auth: header("authorization"), org: header("x-organization-uuid"), version: header("anthropic-version"),
          beta: header("anthropic-beta"), type: header("content-type"), body: text ? JSON.parse(text) : null,
        });
        if (reply === "drop") { req.socket.destroy(); return; }
        res.writeHead(reply[0], { "content-type": "application/json", connection: "close" }).end(typeof reply[1] === "string" ? reply[1] : JSON.stringify(reply[1]));
      });
    });
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    const { port } = this.server.address() as { port: number };
    const env = {
      // No identity, no login and no configuration of the person who runs the test.
      PATH: `${bin}${delimiter}${process.env.PATH ?? process.env.Path}`, HOME: this.home, USERPROFILE: this.home, TZ: "UTC",
      TMPDIR: join(this.root, "tmp"), TMP: join(this.root, "tmp"), TEMP: join(this.root, "tmp"),
      ...(WINDOWS ? { SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, ComSpec: process.env.ComSpec, LOCALAPPDATA: this.home, APPDATA: this.home } : {}),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(this.home, ".gitconfig"), GIT_SSH_COMMAND: `"${process.execPath.replaceAll("\\", "/")}" "${join(this.root, "ssh.js").replaceAll("\\", "/")}"`,
      TOPICS_GITHUB_RATE: "1000", TOPICS_GITHUB_BURST: "1000", TOPICS_DATA_DIR: join(this.root, "state"),
      PARITY_API: `http://127.0.0.1:${port}`,
      PARITY_MODELS: JSON.stringify(bunSaid("models")),
    };
    writeFileSync(join(this.home, ".gitconfig"), "[safe]\n\tdirectory = *\n");
    // What git runs instead of ssh: the «GitHub» of the chats is the local origin.
    writeFileSync(join(this.root, "ssh.js"), `const r = Bun.spawnSync(["git", "upload-pack", ${JSON.stringify(this.origin)}], { stdin: "inherit", stdout: "inherit", stderr: "inherit" }); process.exit(r.exitCode);`);
    this.child = spawn(RUST, [], { cwd: this.root, env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
    this.child.on("exit", (code) => { for (const w of this.waiting.splice(0)) w(JSON.stringify({ gone: `the driver exited ${code}` })); });
    const ready = new Promise<string>((done) => this.waiting.push(done));
    createInterface({ input: this.child.stdout! }).on("line", (line) => this.waiting.shift()?.(line));
    expect(await ready).toBe("ready");
  }

  ask(op: string, args: Any): Promise<Any> {
    return new Promise((done) => {
      this.waiting.push((line) => done(JSON.parse(line)));
      this.child.stdin!.write(`${JSON.stringify({ op, args })}\n`);
    });
  }

  stop() {
    this.child?.stdin!.end();
    this.child?.kill();
    this.server?.close();
  }

  /** What differs by construction: folders, random ids, dates, the words of a JSON parser. */
  normal(v: Any): Any {
    if (Array.isArray(v)) return v.map((x) => this.normal(x));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [this.normal(k), this.normal(x)]));
    if (typeof v !== "string") return v;
    const cut = v.replaceAll(this.root, "<root>").replaceAll(this.root.replaceAll("\\", "/"), "<root>");
    return (WINDOWS ? cut.replace(/<root>[^\s'"`]*/g, (p) => p.replaceAll("\\", "/")) : cut)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<iso>")
      .replace(/(claude\/card-.{1,8}?)-[0-9a-f]{4}(?![0-9a-f])/g, "$1-<x>")
      .replace(/(bridge-screenshot-\w+)-[0-9a-f]{8}/g, "$1-<x>")
      .replace(/slot-probe\/\d+/g, "slot-probe/<ms>")
      .replace(/ECONNRESET: (?=The socket)/, "") // Bun 1.4.5 names the code, 1.4.2 does not
      .replace(/(JSON Parse error|undefined is not an object|null is not an object|Cannot destructure|Right side of assignment|the login has no|\.claude\.json has no).*/, "<unreadable>");
  }
}

const cases = recordedCases(join(import.meta.dir, "cloud.ts"));
/** What Bun said, in the order the run asks: a key names what it was asked for. */
const bunSaid = <T>(key: string): T => cases.take<T>(key.length <= 120 ? key : `${key.slice(0, 40)} #${Bun.hash(key).toString(36)}`);

let base: string;
let rust: Side;
/** The sides a fixture is laid down on: one, now that Bun's answers are data. */
const sides = () => [rust];
const of = <T>(v: T | ((s: Side) => T), s: Side): T => (typeof v === "function" ? (v as (s: Side) => T)(s) : v);

/** A new fake API for both sides. */
function reset(rules: () => Rules = () => () => undefined, pages?: () => Any[][]) {
  for (const s of sides()) s.api = new Fake(rules(), pages?.());
}

/**
 * A node report also says what the live session is doing (MACHINE-87), a field the recording is older than: it is set
 * aside, and everything else is held to what Bun answered.
 */
function recordedShape(op: string, r: Any): Any {
  if (op !== "node.readRun" || r?.ok?.doing === undefined) return r;
  const { doing: _newer, ...ok } = r.ok;
  return { ...r, ok };
}

/** An operation, held to Bun's answer to the same one. Returns the answer. */
async function both(op: string, args: Any | ((s: Side) => Any) = {}): Promise<[Any, Any]> {
  const r = await rust.ask(op, of(args, rust));
  const asked = JSON.stringify(rust.normal(of(args, rust)) ?? null);
  expect(rust.normal(recordedShape(op, r)), `${op} ${asked.slice(0, 300)}`).toEqual(bunSaid(`${op} ${asked}`));
  return [r, r];
}

/** Every request in order, a poll repeated in a row counted once: how many fit depends on the clock. */
function requests(s: Side, unordered: boolean): string[] {
  const all = s.api.log.map((r) => JSON.stringify(s.normal(r)));
  return unordered ? all.sort() : all.filter((r, i) => r !== all[i - 1]);
}
function sameRequests(unordered = false): string[] {
  const got = requests(rust, unordered);
  expect(got).toEqual(bunSaid("requests"));
  return got;
}

const ident = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: WINDOWS ? "NUL" : "/dev/null" };
function sh(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, ...ident } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
}

/** The «cloud» works: one commit on a new branch of origin. */
function work(s: Side, branch: string): void {
  const dir = join(s.root, "cloud");
  rmSync(dir, { recursive: true, force: true });
  sh(["clone", "-q", s.origin, dir]);
  sh(["checkout", "-q", "-b", branch], dir);
  writeFileSync(join(dir, "b.txt"), "two\n");
  sh(["add", "."], dir);
  sh(["commit", "-q", "-m", "work"], dir);
  sh(["push", "-q", "origin", branch], dir);
}

function put(s: Side, path: string, value: unknown) {
  const file = join(s.root, path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}
const login = (token: string, extra: Any = {}) => ({ claudeAiOauth: { accessToken: token, scopes: SCOPES, ...extra } });

const assistant = (uuid: string, ...content: Any[]) => ({ type: "assistant", uuid, parent_tool_use_id: null, message: { role: "assistant", content } });
const said = (uuid: string, text: string) => assistant(uuid, { type: "text", text });
const user = (uuid: string, ...content: Any[]) => ({ type: "user", uuid, parent_tool_use_id: null, message: { role: "user", content } });
const result = (uuid: string, text = "done", extra: Any = {}) => ({ type: "result", subtype: "success", uuid, result: text, duration_ms: 12.5, total_cost_usd: 0.14882410000000001, ...extra });
const ask = (uuid: string, request_id: string, tool_name: string) => ({ type: "control_request", uuid, request_id, request: { subtype: "can_use_tool", tool_name, input: { command: "ls" } } });

describe("claude cloud, Rust against Bun", () => {
  beforeAll(async () => {
    if (!existsSync(RUST)) throw new Error(`no driver at ${RUST}: cargo build --release --manifest-path native/server-remote-agents/Cargo.toml`);
    base = realpathSync(mkdtempSync(join(tmpdir(), "cloud-parity-")));
    const bin = join(base, "bin");
    mkdirSync(bin);
    const script = (name: string, posix: string, cmd: string) => {
      writeFileSync(join(bin, WINDOWS ? `${name}.cmd` : name), WINDOWS ? `@echo off\r\n${cmd}\r\n` : `#!/bin/sh\n${posix}\n`);
      if (!WINDOWS) chmodSync(join(bin, name), 0o755);
    };
    script("security", `k="$HOME/keychain"; [ -f "$k/slow" ] && sleep 3; [ -f "$k/locked" ] && exit 36; [ -f "$k/$3" ] || exit 44; cat "$k/$3"`, "exit /b 44");
    // On Windows the real `ssh -G` answers: a shim there does not give its output back to Bun.
    if (!WINDOWS) script("ssh", `case "$3" in github.com-work) echo "user git"; echo "hostname github.com";; broken) exit 255;; *) echo "hostname $3";; esac`, "");
    script("claude", `cp "$CLAUDE_CONFIG_DIR/next.json" "$CLAUDE_CONFIG_DIR/.credentials.json"`, `copy /Y "%CLAUDE_CONFIG_DIR%\\next.json" "%CLAUDE_CONFIG_DIR%\\.credentials.json" >NUL`);
    rust = new Side(base);
    for (const s of sides()) {
      sh(["init", "--bare", "-q", "-b", "main", s.origin]);
      sh(["clone", "-q", s.origin, s.checkout]);
      writeFileSync(join(s.checkout, "a.txt"), "one\n");
      sh(["checkout", "-q", "-B", "main"], s.checkout);
      sh(["add", "."], s.checkout);
      sh(["commit", "-q", "-m", "base"], s.checkout);
      sh(["push", "-q", "origin", "main"], s.checkout);
    }
    // One after the other: each takes the models from the cases.
    for (const s of sides()) await s.start(bin);
  }, 60_000);

  afterAll(async () => {
    for (const s of sides()) s?.stop();
    await Bun.sleep(100);
    if (base) rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  describe("pure translations", () => {
    test("events of a session become the same chat events", async () => {
      for (const events of [
        recorded.slice(0, 4), recorded.slice(4), recorded,
        [
          assistant("a1", { type: "thinking", thinking: "hm" }, { type: "text", text: "one" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }),
          assistant("a1", { type: "tool_use", id: "t1", name: "Bash" }, { type: "tool_use", id: "t2" }, { type: "tool_use", id: "t3", name: 7, input: null }, { type: "tool_use" }, { type: "text" }, { type: "image" }),
          { ...said("sub", "from a subagent"), parent_tool_use_id: "t1" },
          said("a2", "two"),
          user("u1", { type: "tool_result", tool_use_id: "t1", content: "plain" }, { type: "tool_result", tool_use_id: "t2", is_error: true, content: [{ type: "text", text: "a" }, { type: "image" }, { text: 3 }, "x", { text: null }] }, { type: "tool_result", tool_use_id: "t3" }, { type: "tool_result" }),
          { type: "user", message: { content: "echo" } },
          ask("c1", "r1", "Bash"), ask("c1", "r1", "Bash"), ask("c2", "", "Bash"),
          { type: "control_request", request_id: "r2", request: { subtype: "interrupt" } },
          { type: "control_request", request_id: "r3", request: { tool_name: "Edit" } },
          { type: "system", subtype: "code_change_published", branch: "claude/x" }, { type: "system", subtype: "code_change_published", branch: "claude/y", url: "https://github.com/o/r/pull/1" },
          { type: "rate_limit_event" }, {},
          { type: "result", subtype: "success", uuid: "z" }, result("again"),
        ],
        [{ type: "result", subtype: "error_max_turns" }], [{ type: "result" }],
      ]) await both("applyEvents", { events });
      for (const event of [{}, { type: "control_request" }, { type: "control_request", request_id: "a" }, { type: "control_request", request_id: "a", request: { subtype: null, tool_name: "x" } }, { type: "control_request", request_id: 3, request: { tool_name: "x" } }, ask("a", "b", "c")]) {
        await both("isPermissionAsk", { event });
      }
      for (const tool of ["Bash", "AskUserQuestion", "ExitPlanMode", ""]) await both("decidePermission", { tool });
    });

    test("a refused push is read only in the output of git push", async () => {
      const denied = "fatal: unable to access 'https://github.com/o/r/': The requested URL returned error: 403";
      for (const [command, content] of [
        ["git push -u origin HEAD 2>&1 | tail -5", denied], ["git commit -m 'x'; push", denied], ["git status\ngit push", [{ type: "text", text: "remote: Permission to o/r.git denied to x" }]],
        ["gitk push", denied], ["git -C x push", "Write access to repository not granted"], ["bun test", denied], ["git push", "Everything up-to-date"], ["git push", null], [undefined, denied],
      ]) {
        await both("watchPush", { events: [assistant("a", { type: "tool_use", id: "t", name: "Bash", input: { command } }), user("u", { type: "tool_result", tool_use_id: "t", content }), user("v", { type: "tool_result", tool_use_id: "other", content: denied })] });
      }
      await both("watchPush", { events: [{ type: "assistant" }, { type: "user", message: { content: "x" } }, { type: "result" }] });
    });

    test("prompt, models, companions, origins, bridge lines", async () => {
      const card = { originTaskId: "c", originUrl: "u", text: "Title 😀", model: null, effort: null };
      for (const extra of [{ description: "" }, { description: "  body\n" }, { description: "d", gitIdentity: { name: 'A "B"', email: "a@b" } }, { description: "d", gitIdentity: { name: "", email: "" } }, { description: "d", gitIdentity: { email: "a@b" } }]) {
        for (const bridge of ["", "## Bridge"]) await both("sessionPrompt", { body: { ...card, ...extra }, branch: "claude/x", revision: "main", bridge });
      }
      for (const selection of [null, "", "opus", "claude-code:sonnet", " HAIKU ", "claude-sonnet-4-5", "openai:gpt-5", "x:claude-Opus-5-1"]) await both("modelFor", { selection });
      const configured = "acme/jarvis, acme/tool.kit,bad,/x, acme/own ";
      for (const text of ["", "see acme/jarvis", "ACME/JARVIS!", "acme/jarvis-old", "in ~/.claude/jarvis/scripts", "~/.claude/jarvis2", "acme/toolXkit and acme/tool.kit.", "acme/tool.kit,", "acme/own", "jarvis says hi", "acme/jarvis-x acme/jarvisé"]) {
        await both("companions", { text, own: "Acme/Own", configured });
        await both("companions", { text, own: null, configured: "" });
      }
      const slugs = [];
      for (const origin of [
        "git@github.com:o/r.git", "https://github.com/o/r", "https://github.com/o/r/", ["HTTPS://user:p", "GitHub.com/o/r.GIT"].join("@"), "ssh://git@ssh.github.com:443/o/r.git", "git@github.com-work:o/r", "git@broken:o/r",
        "https://github.com-work/o/r", "https://notgithub.com/o/r", "https://github.com.evil.example/o/r", "/tmp/github.com/o/r", "git@evil;x:o/r", "https://github.com/o", "https://github.com/o/r/tree", "file:///github.com/o/r", "github.com:/o/r", "", " git@github.com:o/r.git\n", "git+ssh://git@github.com/o/r", "git://github.com/o/r",
      ]) slugs.push((await both("slug", { origin }))[0].ok);
      expect(slugs.filter(Boolean)).toHaveLength(WINDOWS ? 9 : 10);
      await both("bridgeRequests", { text: "[[mac-bridge screenshot token=a.b-c url=https://x.y/z]] [[mac-bridge screenshot token=! url=x]] [[mac-bridge video token=a url=b]]\n[[mac-bridge screenshot token=q url=w]]" });
      for (const url of [null, "", "claude-cloud://", "http://x"]) await both("isCloudBaseUrl", { url });
      for (const text of ["usage limit reached", "Rate-limit", "TOO MANY REQUESTS", "nope", ""]) await both("quotaText", { text });
      await both("blockMs");
    });

    test("capacity and the reason the row is off", async () => {
      const pace = [{ account: "a", usedPct: 3.5, ratePerHour: 1, allowedPerHour: 2, resetsAtMs: null, over: false }];
      for (const input of [{ liveSessions: 3, slots: 8 }, { liveSessions: -1, slots: null }, { liveSessions: 9, slots: 8, measuredSlots: 4, quotaLeft: 0.5, offReason: "x", slotsReason: "y", pace }, { liveSessions: 1, slots: 8, measuredSlots: 0 }]) await both("capacity", { input });
      for (const enabled of [true, false]) for (const switchedOff of [true, false]) for (const configDirs of [0, 1]) for (const env of [null, { ok: true, reason: "" }, { ok: false, reason: "" }, { ok: false, reason: "why" }]) {
        await both("offReason", { enabled, switchedOff, configDirs, env, switcherAccounts: 2 });
      }
    });
  });

  describe("state machines", () => {
    test("repository refusals expire, and only all accounts together count", async () => {
      for (const holdMs of [1_000, undefined]) {
        await both("refusals", { holdMs, steps: [
          { at: 0, all: "o/r", accounts: [] }, { at: 0, refuse: "o/r", account: "a" }, { at: 1, live: "o/r", account: "a" }, { at: 1, all: "o/r", accounts: ["a", "b"] }, { at: 5, refuse: "o/r", account: "b" }, { at: 5, refuse: "o/r", account: null },
          { at: 6, all: "o/r", accounts: ["a", "b", null] }, { at: 6, live: "o/x", account: "a" }, { at: 1_000, live: "o/r", account: "a" }, { at: 6 * HOUR + 4, all: "o/r", accounts: ["b"] }, { at: 6 * HOUR + 5, all: "o/r", accounts: ["b"] },
        ] });
      }
    });

    test("the gate: boot read, locked back-off, one read at a time, failures", async () => {
      const recheck = (at: number) => ({ at, do: "recheck" });
      const settled = { do: "settled" };
      const no = { present: false, locked: false };
      const yes = { present: true, locked: false };
      for (const c of [
        { reads: [yes], steps: [{}, recheck(1)] },
        { reads: [no, no, yes], steps: [recheck(1), recheck(2), recheck(3)] },
        { reads: [{ present: false, locked: true }, yes], steps: [recheck(1), recheck(59_999), recheck(60_000)] },
        { quiet: true, reads: [yes, yes], steps: [recheck(1)] },
        { reads: [no], later: [no, { error: "boom" }, { ...no, skipped: "timeout" }, yes], steps: [recheck(1), settled, recheck(2), settled, recheck(3), recheck(70_000), settled, recheck(140_000), recheck(140_001), settled, recheck(140_002)] },
        { reads: [no], later: [{ present: false, locked: true }, yes], steps: [recheck(1), settled, recheck(2), settled, recheck(61_000), settled] },
      ]) await both("gate", { quiet: false, ...c });
    });

    test("the seats: measured, held by a quota refusal, measured again", async () => {
      const steps = [{}, { measure: 3 }, { at: 2_000, measure: 1 }, { at: 3_000, refuse: `usage limit ${"x".repeat(150)}` }, { at: 4_000, measure: 1, refuse: "again" }, { at: 4_000_000, measure: 1 }, { at: 30_000_000, measure: 1 }, { at: 60_000_000, measure: 1 }, { at: 90_000_000, measure: 1 }];
      for (const measures of [
        [{ accepted: 4 }, { accepted: 4, refusal: { message: "usage limit reached" } }, { accepted: 4, refusal: { status: 429, message: "slow down" } }, { accepted: 6, refusal: { status: 500, message: "broken" } }],
        [null, { fail: "network" }, { accepted: 0, refusal: { message: "no room" } }, { accepted: 0 }], [],
      ]) for (const pace of [{}, { everyMs: 1_000, holdMs: 90_000 }]) await both("slots", { ...pace, measures, steps });
      await both("slots", { holdMs: 60_000, measures: [], steps: Array.from({ length: 7 }, (_, i) => ({ at: 2_000 + i, refuse: "q" })) });
    });

    test("the rotation: order, blocks, renewals", async () => {
      const accounts = [{ name: "a", label: "A", priority: 3 }, { name: "b", label: null, priority: 2 }, { name: "c", label: null, priority: 1 }, { name: "d", label: null, priority: 0, billing: true }];
      await both("rotation", {
        config: { accounts, quotas: { a: { fiveHour: 95, sevenDay: 12.5, resetsAtMs: 9_000 }, b: { fiveHour: null, sevenDay: null } }, readings: { c: { fiveHour: 1, sevenDay: 2, weekResetsAtMs: 5_000 } }, refreshed: { a: { fiveHour: 0, sevenDay: 94.9, weekResetsAtMs: 8_000 } } },
        steps: [{}, { refresh: true }, { block: "a", kind: "quota", why: "w".repeat(200) }, { block: "c", kind: "github", why: "g", until: 4_000 }, { block: "b", kind: "refused", why: "r", until: 5 }, { at: 4_000, quotas: { a: null } }, { at: 5_000 }, { at: 8_000 }, { at: 30 * 60_000 + 1_000 }, { at: 7 * HOUR }],
      });
    });

    test("the load of an account and the cached quota", async () => {
      await both("load", {
        now: 10 * HOUR, persisted: { s1: { account: "a", startedAt: 10 * HOUR - 5 }, s2: { account: "a" }, s3: { account: "b" }, s4: { account: "a", startedAt: 1 } },
        runs: { s2: { account: "a", done: true }, s4: {}, s5: { account: "a", startedAt: 10 * HOUR }, s6: { account: "a", refused: "x" }, s7: { account: "b", finished: true } },
        steps: [{ of: "a" }, { of: "b" }, { of: "z" }, { reserve: "a", of: "a" }, { reserve: "z", of: "z" }, { release: true, of: "a" }, { release: true, of: "z" }],
      });
      const q = (n: number) => ({ fiveHour: n, sevenDay: null, resetsAtMs: null, weekResetsAtMs: null });
      for (const ttlMs of [100, undefined]) {
        await both("cachedQuota", { ttlMs, reads: [q(1), "fail", null, q(4)], steps: [{ get: "a" }, { get: "a" }, { at: 100, get: "a" }, { at: 60_000, refresh: "a", get: "a" }, { at: 130_000, get: "a" }, { at: 200_000, refresh: "a", get: "a" }] });
      }
    });
  });

  describe("logins", () => {
    test("switcher accounts: scopes, priority, payment, names", async () => {
      for (const s of sides()) {
        const dir = "switcher";
        for (const [name, value] of Object.entries({
          "auto-2.json": login("t"), "auto-2.priority": "1\n", "auto-10.json": login("t"), "Auto-3.json": { scopes: SCOPES }, "auto-3.priority": "0x2", "main.json": { claudeAiOauth: { scopes: SCOPES.join(" ") } }, "main.label": "  Work \n",
          "main.priority": "nope", "_x.json": login("t"), "weak.json": { claudeAiOauth: { scopes: ["user:inference"] } }, "broken.json": "{", "none.json": "null", "auto-2.billing": { since: 1 }, "auto-10.billing": "[]", "main.billing": "{", "notes.txt": "x",
        })) put(s, `${dir}/${name}`, value);
      }
      const [b] = await both("listAccounts", (s: Side) => ({ dir: join(s.root, "switcher") }));
      expect(b.ok.length).toBeGreaterThanOrEqual(5);
      await both("listAccounts", (s: Side) => ({ dir: join(s.root, "switcher") }));
      await both("listAccounts", (s: Side) => ({ dir: join(s.root, "missing") }));
      const logged = async (s: Side) => ((await s.ask("logs", {})).ok as string[]).map((l) => s.normal(l)).sort();
      const mine = await logged(rust);
      expect(mine).toEqual(bunSaid("logs of the listing"));
      expect(mine).toHaveLength(2);
    });

    test("the configured account, its substitutes and the Keychain", async () => {
      reset();
      await both("env", { set: { TOPICS_CLAUDE_CLOUD_CONFIG_DIRS: null } });
      await both("resolveAccount", { wanted: "main" });
      for (const s of sides()) {
        put(s, "home/.claude/account-switcher/accounts/able.json", login("tok-able"));
        put(s, "home/.claude/account-switcher/accounts/weak.json", { claudeAiOauth: { accessToken: "tok-weak", scopes: ["user:inference"] } });
        put(s, "home/.claude/account-switcher/accounts/empty.json", { claudeAiOauth: {} });
        put(s, "home/.claude/account-switcher/accounts/bare.json", {});
        put(s, "home/.claude/account-switcher/accounts/torn.json", "{");
      }
      for (const wanted of [null, "able", "weak", "weak", "missing"]) await both("resolveAccount", { wanted });
      await both("logs");
      for (const c of [{ account: "able" }, { account: "able" }, { account: "weak" }, { pin: "able" }, { pin: "weak" }, { pin: "empty" }, { pin: "bare" }, { pin: "torn" }, { pin: "missing" }, { real: false, account: "able" }]) await both("credentials", { real: true, ...c });
      // No configured account: the Keychain login, which on this system may not exist.
      await both("credentials", { real: true });
      if (!WINDOWS) {
        for (const s of sides()) put(s, "home/keychain/Claude Code-credentials", login("tok-keychain"));
        await both("credentials", { real: true });
        for (const s of sides()) put(s, "home/.claude.json", { oauthAccount: { organizationUuid: "org-home" } });
        const [b] = await both("credentials", { real: true });
        expect(b.ok).toEqual({ accessToken: "tok-keychain", orgUuid: "org-home", accountId: "keychain" });
        await both("credentials", { real: true, pin: "keychain" });
        await both("env", { set: { TOPICS_CREDENTIALS_KEYCHAIN: "0" } });
        await both("credentials", { real: true });
        await both("env", { set: { TOPICS_CREDENTIALS_KEYCHAIN: null } });
      }
      sameRequests();
      reset(() => (r) => (r.path === "/api/oauth/profile" ? [r.auth.includes("able") ? 200 : 500, "no"] : undefined));
      for (const s of sides()) { put(s, "home/.claude/account-switcher/accounts/p1.json", login("able-1")); put(s, "home/.claude/account-switcher/accounts/p2.json", login("x")); }
      for (const pin of ["p1", "p2"]) await both("credentials", { real: true, pin });
      sameRequests();
    });

    test("login folders: file, renewal, quota, weekly wall", async () => {
      const soon = Date.now() + 60_000;
      const usage: Record<string, Any> = {
        a: { five_hour: { utilization: 40, resets_at: "2026-11-01T03:00:00.123456+00:00" }, seven_day: { utilization: 20, resets_at: null } }, b2: { five_hour: null, seven_day: { utilization: 5.5 } },
        wall: { five_hour: { utilization: 1 }, seven_day: { utilization: 99, resets_at: "2999-01-01T00:00:00Z" } }, wall2: { seven_day: { utilization: 100 } }, past: { seven_day: { utilization: 100, resets_at: "2020-02-29T10:00:00+02:00" } },
      };
      reset(() => (r) => {
        const who = r.auth.replace("Bearer ", "");
        return r.path === "/api/oauth/usage" ? (usage[who] ? [200, usage[who]] : [who === "gone" ? 401 : 503, "no"]) : undefined;
      });
      for (const s of sides()) {
        put(s, "in/a/.credentials.json", login("a", { expiresAt: Date.now() + 9 * HOUR }));
        put(s, "in/b/.credentials.json", login("b1", { expiresAt: soon }));
        put(s, "in/b/next.json", login("b2", { expiresAt: Date.now() + 9 * HOUR }));
        put(s, "in/stuck/.credentials.json", login("stuck", { expiresAt: 5 }));
        for (const who of ["wall", "wall2", "past", "gone"]) put(s, `in/${who}/.credentials.json`, login(who));
        put(s, "in/weak/.credentials.json", { claudeAiOauth: { accessToken: "w", scopes: ["user:inference"], expiresAt: "x" } });
        put(s, "in/torn/.credentials.json", "{");
        put(s, "in/empty/.credentials.json", { claudeAiOauth: {} });
      }
      const dir = (name: string) => `in/${name}`;
      const names = ["a", "b", "stuck", "wall", "past", "weak", "torn", "empty", "missing"];
      const strip = async (op: string, args: Any) => {
        // `expiresAt` was written a moment apart on the two sides.
        const mine = JSON.stringify(rust.normal(await rust.ask(op, args))).replace(/"expiresAt":\d{9,}/g, '"expiresAt":0');
        expect(mine, `${op} ${JSON.stringify(args)}`).toEqual(bunSaid(`${op} ${JSON.stringify(args)}`));
        return JSON.parse(mine!);
      };
      for (const name of names) await strip("readDirLogin", { dir: dir(name) });
      expect((await strip("pickDirLogin", { dirs: [dir("torn"), dir("weak"), dir("a")] })).ok.accessToken).toBe("a");
      expect((await both("pickDirLogin", { dirs: [dir("weak")] }))[0].ok).toBeNull();
      expect((await strip("renewedDirLogin", { dir: dir("b") })).ok.accessToken).toBe("b2");
      await strip("renewedDirLogin", { dir: dir("stuck") });
      await strip("renewedDirLogin", { dir: dir("missing") });
      for (const dirs of [["a", "b"], ["wall"], ["wall2", "past"], ["gone", "stuck", "weak", "missing"], ["gone", "a"], []]) await strip("chooseDirLogin", { dirs: dirs.map(dir) });
      sameRequests();
      // Through the environment, as the server asks for them.
      await both("env", { set: { TOPICS_CLAUDE_CLOUD_CONFIG_DIRS: ` ${dir("a")}: ${dir("b")}:` } });
      await both("configDirs");
      for (const pin of [null, dir("a"), dir("weak"), dir("gone")]) await both("credentials", { real: true, pin });
      await both("env", { set: { TOPICS_CLAUDE_CLOUD_CONFIG_DIRS: dir("weak") } });
      await both("credentials", { real: true });
      for (const unlocked of [true, false, null]) { await both("probe", { unlocked }); await both("bootProbe", { unlocked }); }
      await both("env", { set: { TOPICS_CLAUDE_CLOUD_CONFIG_DIRS: dir("a") } });
      await both("probe", { unlocked: false });
      await both("env", { set: { TOPICS_CLAUDE_CLOUD_CONFIG_DIRS: null } });
      sameRequests();
      await both("logs");
      for (const d of ["/x/y", "", "é"]) await both("keychainService", { dir: d });
    });

    test.skipIf(WINDOWS)("the Keychain: a folder's own item, locked, absent, too slow", async () => {
      const service = (await both("keychainService", { dir: "in/mac" }))[0].ok;
      for (const s of sides()) put(s, `home/keychain/${service}`, login("from-keychain"));
      const [b] = await both("readDirLogin", { dir: "in/mac" });
      expect(b.ok.accessToken).toBe("from-keychain");
      const probes = async () => { for (const unlocked of [true, false, null]) { await both("probe", { unlocked }); await both("bootProbe", { unlocked }); } };
      await probes();
      for (const s of sides()) rmSync(join(s.home, "keychain/Claude Code-credentials"), { force: true });
      await probes();
      for (const s of sides()) put(s, "home/keychain/locked", "");
      await probes();
      for (const set of [{ TOPICS_CLAUDE_CLOUD: "0" }, { TOPICS_CLAUDE_CLOUD: null, TOPICS_CREDENTIALS_KEYCHAIN: "0" }, { TOPICS_CREDENTIALS_KEYCHAIN: null }]) { await both("env", { set }); await probes(); }
      for (const s of sides()) { rmSync(join(s.home, "keychain/locked")); put(s, "home/keychain/slow", ""); }
      const [slow] = await both("probe", { unlocked: true, timeoutMs: 200 });
      expect(slow.ok.skipped).toBe(true);
      for (const s of sides()) rmSync(join(s.home, "keychain/slow"));
    });

    test("the quota of a switcher account", async () => {
      reset(() => (r) => [r.auth.includes("able") ? 200 : 500, { five_hour: { utilization: 96, resets_at: "2026-11-01T03:00:00Z" }, seven_day: { utilization: 97, resets_at: "garbage" } }]);
      for (const account of ["able", "weak", "missing", "bare"]) await both("accountQuota", { account });
      reset(() => () => [200, "not json"]);
      await both("accountQuota", { account: "able" });
      reset(() => () => "drop");
      await both("accountQuota", { account: "able" });
      reset(() => () => [200, { five_hour: 3, seven_day: { utilization: "9" } }]);
      await both("accountQuota", { account: "able" });
      sameRequests();
      await both("logs");
    });
  });

  describe("the sessions API", () => {
    const create = { title: "t", prompt: "p\n😀", source: { repo: "o/r", revision: "main" }, extraSources: [{ repo: "o/x", revision: "dev" }], deliveryBranch: "claude/x", model: "m", effort: "high", environmentId: "e" };
    const calls: Array<[string, Any[]]> = [
      ["accountKey", []], ["defaultEnvironmentId", []], ["defaultEnvironmentId", ["pinned"]], ["createSession", [create]], ["createSession", [{ ...create, effort: undefined, extraSources: undefined }, "pinned"]],
      ["setPermissionMode", ["s1", "plan"]], ["getSession", ["s1", "pinned"]], ["events", ["s1"]], ["events", ["s1", "a b/ü&'(1)!*~"]], ["sendMessage", ["s1", "hello"]], ["stopSession", ["s1"]],
      ["respondPermission", ["s1", "r1", true]], ["respondPermission", ["s1", "r1", false, "why", "pinned"]], ["respondPermission", ["s1", "r1", false]],
    ];

    test("every call sends the same request", async () => {
      reset();
      await both("creds", { best: "acc" });
      for (const real of [true, false]) for (const [method, args] of calls) await both("api", { real, method, args });
      expect(sameRequests().length).toBeGreaterThan(25);
    });

    test("every refusal is the same error", async () => {
      const long = `GitHub repository access check failed for o/r ${"é😀".repeat(120)}`;
      const answers: Reply[] = [[401, "no"], [403, "no"], [400, long], [400, "bad request"], [404, "?"], [409, "archived"], [429, "usage limit reached"], [500, long], [200, "not json"], "drop", [200, { environments: [] }]];
      for (const reply of answers) {
        reset(() => () => reply);
        for (const [method, args] of calls) {
          // A 2xx answer without what it must carry is a TypeError in Bun, an error of its own in Rust.
          if (Array.isArray(reply) && reply[0] === 200 && typeof reply[1] !== "string" && method !== "defaultEnvironmentId") continue;
          await both("api", { real: true, method, args });
        }
        sameRequests();
      }
      await both("creds", { fail: "no login here" });
      reset();
      for (const [method, args] of calls) await both("api", { real: true, method, args });
      expect(sameRequests()).toEqual([]);
      await both("creds", { best: "acc" });
      // Only one half of a stop failing is not a failure.
      for (const half of ["/events", "/archive"]) {
        reset(() => (r) => (r.path.endsWith(half) ? [500, "x"] : undefined));
        await both("api", { real: true, method: "stopSession", args: ["s1"] });
        sameRequests();
      }
    });

    test("the measurement of the seats opens, counts and closes", async () => {
      for (const [room, max] of [[2, 5], [9, 3], [0, 3]] as const) {
        reset(() => (r, api) => (r.path === "/v1/sessions" && api.created.length >= room ? [429, "usage limit"] : undefined));
        const [b] = await both("measureSlots", { real: true, repo: "o/r", max });
        expect(b.ok.accepted).toBe(Math.min(room, max));
        sameRequests(true);
      }
      reset(() => () => [403, "no"]);
      await both("measureSlots", { real: true, repo: "o/r", max: 3 });
    });
  });

  describe("turns of a chat session", () => {
    const options = { source: { repo: "o/r", revision: "main" }, deliveryBranch: "claude/x", model: "m", pollMs: 5 };
    /** One turn on a new runner: same events in the same order, same requests. */
    async function turn(pages: Any[][], extra: Any = {}, rules?: () => Rules) {
      reset(rules, () => structuredClone(pages));
      const [b] = await both("turn", { fresh: true, real: true, key: "k", message: "do x", ...extra, options: { ...options, ...extra.options } });
      return { ...b.ok, requests: sameRequests() };
    }

    test("text, thinking, tools, a delivered branch", async () => {
      const t = await turn([
        [{ type: "user", uuid: "e", message: { content: "do x" } }, assistant("a", { type: "thinking", thinking: "hm" }, { type: "text", text: "hello" })],
        [],
        [{ ...assistant("b", { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }), more: true }],
        [user("c", { type: "tool_result", tool_use_id: "t1", content: "file", is_error: true })],
        [{ type: "system", subtype: "code_change_published", uuid: "d", branch: "claude/x", url: "https://github.com/o/r/pull/1" }, said("f", "bye"), result("g")],
      ]);
      expect(t.log.map((e: Any) => e.type)).toEqual(["thinkingDelta", "textDelta", "toolStart", "toolResult", "textDelta", "done"]);
      expect(t.result).toEqual({ sessionId: "session_1", outcome: "done", deliveredBranch: "claude/x", deliveredUrl: "https://github.com/o/r/pull/1" });
    });

    test("permission requests: the policy, a caller's own verdict, a refused answer", async () => {
      const pages = [[ask("a", "r1", "Bash"), ask("b", "r2", "AskUserQuestion"), { type: "control_request", uuid: "c", request_id: "r3", request: { subtype: "interrupt" } }], [ask("d", "r1", "Bash"), result("e")]];
      const t = await turn(pages);
      expect(t.requests.filter((r) => r.includes("control_response"))).toHaveLength(2);
      const own = await turn(pages, { verdict: { allow: false, message: "not now" } });
      expect(own.asked).toHaveLength(2);
      const refused = await turn(pages, {}, () => (r) => (r.body?.events?.[0]?.type === "control_response" ? [500, "x"] : undefined));
      expect(refused.result.error.status).toBe(500);
    });

    test("an error of the turn, a stall, an interruption, a network that goes away", async () => {
      expect((await turn([[said("a", "x"), { type: "result", subtype: "error_during_execution", uuid: "b" }]])).result.outcome).toBe("error");
      expect((await turn([[said("a", "x"), { type: "system", subtype: "code_change_published", uuid: "b", branch: "claude/x" }]], { options: { stallMs: 60 } })).result.outcome).toBe("stalled");
      expect((await turn([[said("a", "x")]], { abortAfterMs: 150 })).result.outcome).toBe("aborted");
      expect((await turn([], { abortAfterMs: 150, options: { pollMs: 60_000 } })).result.outcome).toBe("aborted");
      const flaky = () => { let n = 0; return ((r) => (r.method === "GET" && r.path.includes("/events") && n++ < 3 ? (n === 1 ? "drop" : [502, "bad gateway"]) : undefined)) as Rules; };
      expect((await turn([[result("a")]], {}, flaky)).result.outcome).toBe("done");
    });

    test("a launch the API refuses: no environment, no repository, no quota, no login", async () => {
      const launch = (reply: Reply) => () => ((r) => (r.path === "/v1/sessions" ? reply : undefined)) as Rules;
      const reasons = [
        await turn([], {}, () => (r) => (r.path === "/v1/environment_providers" ? [200, { environments: [] }] : undefined)),
        await turn([], {}, launch([400, "GitHub repository access check failed"])), await turn([], {}, launch([429, "usage limit"])), await turn([], {}, launch("drop")),
      ].map((t) => t.result.error.reason);
      expect(reasons).toEqual(["cloud_account", "cloud_repo", null, null]);
      await turn([[result("a")]], {}, () => (r) => (r.body?.events?.[0]?.request?.subtype === "set_permission_mode" ? [500, "x"] : undefined));
    });

    test("a second turn skips the old events, keeps the account, and keeps its own runner", async () => {
      await both("creds", { best: "first" });
      reset(undefined, () => [[result("a", "one")], [{ ...said("late", "old"), more: true }], [said("late2", "old")], [said("b", "new"), result("c", "two")]]);
      const send = (fresh: boolean, message: string) => both("turn", { fresh, real: true, key: "k", message, options });
      await send(true, "one 😀".repeat(20));
      await both("creds", { best: "second" });
      const [b] = await send(false, "two");
      expect(b.ok.log.map((e: Any) => e.text ?? e.message.result)).toEqual(["new", "two"]);
      const log = sameRequests();
      expect(log.some((r) => r.includes("bearer-first"))).toBe(true);
      expect(log.filter((r) => r.includes("bearer-second"))).toEqual([]);
      reset(() => (r) => (r.path.includes("/events") ? [500, "x"] : undefined));
      await send(false, "three");
      sameRequests();
      await both("creds", { best: "acc" });
    });
  });

  describe("the chat provider", () => {
    test("branch, model and account of a chat; its events", async () => {
      reset(undefined, () => [[said("a", "hi"), result("b")]]);
      for (const s of sides()) { sh(["config", "remote.origin.url", "git@github.com:o/r.git"], s.checkout); sh(["remote", "set-head", "origin", "main"], s.checkout); }
      await both("provider.open", { real: false, model: "sonnet" });
      await both("provider.workspace", (s: Side) => ({ key: "topic:abc/déf--a very long session key", path: s.checkout }));
      await both("provider.workspace", (s: Side) => ({ key: "nowhere", path: s.home }));
      await both("provider.info");
      await both("provider.start");
      await both("provider.info");
      const key = "topic:abc/déf--a very long session key";
      await both("provider.send", { chat: 1, key, message: "hello" });
      const [b] = await both("provider.wait", { chat: 1, ends: 1 });
      expect(b.ok.at(-1).type).toBe("done");
      expect(rust.api.created[0].session_context.sources[0]).toEqual({ type: "git_repository", url: "https://github.com/o/r", revision: "main" });
      sameRequests();

      // A branch only on this disk starts from the default one, a pushed one from itself.
      for (const [branch, pushed] of [["only-here", false], ["pushed", true]] as const) {
        for (const s of sides()) { sh(["checkout", "-q", "-B", branch], s.checkout); if (pushed) sh(["push", "-q", s.origin, branch], s.checkout); }
        reset(undefined, () => [[{ type: "result", subtype: "error_max_turns", uuid: "z" }]]);
        await both("provider.open", { real: false });
        await both("provider.send", { chat: 2, key, message: "again", model: "haiku" });
        await both("provider.wait", { chat: 2, ends: 1 });
        expect(rust.api.created[0].session_context.sources[0].revision).toBe(pushed ? "pushed" : "main");
        sameRequests();
      }
      for (const s of sides()) sh(["checkout", "-q", "main"], s.checkout);
    });

    test("no repository, a refused API, a stop, the diagnosis", async () => {
      reset();
      await both("provider.open", { real: true, account: "missing" });
      for (const key of ["nowhere", "unknown"]) {
        await both("provider.send", { chat: 3, key, message: "x" });
        await both("provider.wait", { chat: 3, ends: 1 });
      }
      await both("env", { set: { TOPICS_CREDENTIALS_KEYCHAIN: "0" } });
      const key = "topic:abc/déf--a very long session key";
      await both("provider.open", { real: true });
      await both("provider.diagnose");
      await both("provider.send", { chat: 4, key, message: "x" });
      const [b] = await both("provider.wait", { chat: 4, ends: 1 });
      expect(b.ok[0].error).toContain("credenziali del cloud non leggibili");
      await both("provider.open", { real: false });
      await both("provider.diagnose");
      await both("provider.complete");
      await both("provider.abort", { key: "nobody" });
      // Stopped while it polls: one `aborted`, and the session is left running.
      sameRequests();
      reset();
      /** Until both sides have asked for the events of the nth session. */
      const polled = async (n: number) => {
        const asked = (s: Side) => s.api.log.some((r) => r.method === "GET" && r.path.startsWith(`/v1/sessions/session_${n}/events`));
        for (let i = 0; i < 1_000 && !sides().every(asked); i++) await Bun.sleep(10);
      };
      for (const [i, stop] of ["provider.abort", "provider.stop"].entries()) {
        await both("provider.send", { chat: 5, key, message: "long" });
        await polled(i + 1);
        await both(stop, { key });
        expect((await both("provider.wait", { chat: 5, ends: 1 }))[0].ok.at(-1).type).toBe("aborted");
        await both("provider.open", { real: false });
      }
      // A second message on the same chat interrupts the first.
      await both("provider.send", { chat: 6, key, message: "one" });
      await polled(3);
      await both("provider.send", { chat: 7, key, message: "two" });
      await both("provider.wait", { chat: 6, ends: 1 });
      await polled(4);
      await both("provider.stop");
      await both("provider.wait", { chat: 7, ends: 1 });
      sameRequests();
      await both("env", { set: { TOPICS_CREDENTIALS_KEYCHAIN: null } });
      await both("logs");
    });
  });

  describe("the node of the remote lane", () => {
    const card = { originTaskId: "abcdef1234567890", originUrl: "https://github.com/o/r", text: "Title", description: "Body", model: "claude-code:sonnet", effort: "low", baseBranch: "main" };
    const local = (s: Side) => ({ ...card, originUrl: s.origin, baseBranch: null });
    const accounts = ["a", "b"];
    const state = (slug = "o/r") => both("node.state", { accounts: ["a", "b", "acc", "keychain"], slug });
    const open = (extra: Any | ((s: Side) => Any) = {}) => both("node.open", (s: Side) => ({ real: true, checkout: s.checkout, statePath: join(s.root, "runs/state.json"), ...of(extra, s) }));
    const saved = () => {
      const read = (s: Side) => { const f = join(s.root, "runs/state.json");
        if (!existsSync(f)) return null;
        const text = readFileSync(f, "utf8");
        expect(text).toBe(JSON.stringify(JSON.parse(text), null, 2));
        return JSON.stringify(s.normal(JSON.parse(text)));
      };
      const mine = read(rust);
      expect(mine).toEqual(bunSaid("saved state"));
      return mine;
    };
    const fresh = () => { for (const s of sides()) rmSync(join(s.root, "runs"), { recursive: true, force: true }); };
    const read = (runId: string) => both("node.readRun", { runId });
    const push = (...events: Any[]) => { for (const s of sides()) s.api.events.push(...events.map((e) => (typeof e === "function" ? e(s) : e))); };
    const pushed = (kind: "vcs_state_changed" | "code_change_published", name: (s: Side) => string) => (s: Side) => ({ type: "system", subtype: kind, uuid: `p${s.api.events.length}`, kind: "push", branch: name(s) });

    /** Launches a card on the local origin and swallows the first report, as the lane does. */
    async function launched(extra: Any | ((s: Side) => Any) = {}, rules?: () => Rules) {
      fresh();
      reset(rules);
      await both("clock", { at: 1_000_000 });
      await open((s: Side) => ({ real: false, ...of(extra, s) }));
      const [b] = await both("node.createRun", (s: Side) => ({ body: local(s) }));
      const runId = b.ok as string;
      await read(runId);
      return runId;
    }
    const over = async (runId: string) => { const [b] = await read(runId); sameRequests(); await state(); saved(); return b.ok; };

    test("a delivered branch: found under its name, with a suffix, or as the session declares it; its bundle", async () => {
      for (const name of [(s: Side) => s.api.branch(), (s: Side) => `${s.api.branch()}-jkf907`, (s: Side) => `claude/other-${s.api.created.length}`]) {
        const runId = await launched();
        const working = await both("node.readRun", { runId });
        expect(working[0].ok.aliveAt).toBe(1_000_000);
        for (const s of sides()) work(s, name(s));
        push(said("m", "working"), pushed("vcs_state_changed", name), result("z", "all done"));
        const done = await over(runId);
        expect(done.dispatchState).toBe("delivered");
        const bundles = await Promise.all(sides().map((s) => s.ask("node.fetchBundle", { runId })));
        const heads = bundles.map((b, i) => {
          const s = sides()[i]!;
          const file = join(s.root, "got.bundle");
          writeFileSync(file, Buffer.from(b.ok.bytes, "base64"));
          sh(["bundle", "verify", "-q", file], s.checkout);
          return s.normal(sh(["bundle", "list-heads", file], s.checkout));
        });
        expect(heads[0]).toEqual(bunSaid("bundle heads"));
        expect((await both("node.fetchBundle", { runId }))[0].error.message).toContain("nessun bundle");
        for (const s of sides()) expect(readdirSync(join(s.root, "tmp")).filter((f) => f.startsWith("topics-cloud-bundle-"))).toEqual([]);
        for (const s of sides()) sh(["push", "-q", s.origin, `:refs/heads/${name(s)}`], s.checkout);
      }
      // By suffix alone, with no event that says so; and an empty delivery.
      const runId = await launched();
      for (const s of sides()) sh(["push", "-q", s.origin, `main:refs/heads/${s.api.branch()}-x1`], s.checkout);
      push(result("z", ""));
      expect((await over(runId)).dispatchState).toBe("delivered");
      expect((await both("node.fetchBundle", { runId }))[0].ok).toEqual({ empty: true });
    });

    test("no branch, two branches, a failed session, a checkout that is not here, a cancel after the delivery", async () => {
      let runId = await launched();
      push(result("z", "could not"));
      expect((await over(runId)).dispatchError).toBe("cloud_no_branch");
      runId = await launched();
      for (const s of sides()) for (const tail of ["zzz", "aaa"]) sh(["push", "-q", s.origin, `main:refs/heads/${s.api.branch()}-${tail}`], s.checkout);
      push(result("z"));
      expect((await over(runId)).reason).toContain("-aaa`, `");
      for (const extra of [{ result: "it broke" }, { result: undefined }]) {
        runId = await launched();
        push({ ...result("z"), subtype: "error_during_execution", ...extra });
        expect((await over(runId)).dispatchError).toBe("cloud_session_failed");
      }
      runId = await launched({ checkout: null });
      for (const s of sides()) sh(["push", "-q", s.origin, `main:refs/heads/${s.api.branch()}`], s.checkout);
      push(result("z"));
      expect((await over(runId)).dispatchError).toBe("cloud_bundle_failed");
      runId = await launched((s: Side) => ({ checkout: s.home }));
      for (const s of sides()) sh(["push", "-q", s.origin, `main:refs/heads/${s.api.branch()}`], s.checkout);
      push(result("z"));
      expect((await over(runId)).dispatchError).toBe("cloud_bundle_failed");
      runId = await launched();
      for (const s of sides()) sh(["push", "-q", s.origin, `main:refs/heads/${s.api.branch()}`], s.checkout);
      push(result("z"));
      await over(runId);
      await both("node.cancelRun", { runId });
      expect(sameRequests().some((r) => r.includes("/archive"))).toBe(false);
    });

    test("an origin that does not answer: ten rounds, then a person", async () => {
      const runId = await launched({ git: [{ match: "ls-remote --symref", stdout: "ref: refs/heads/dev\tHEAD\n" }, { match: "ls-remote", code: 128, stderr: "no route" }] });
      expect(rust.api.created[0].session_context.sources[0].revision).toBe("dev");
      push(result("z"));
      for (let i = 0; i < 9; i++) expect((await read(runId))[0].ok.status).toBe("in_progress");
      expect((await over(runId)).dispatchError).toBe("cloud_origin_unreachable");
      await read("unknown");
    });

    test("a push GitHub refused is remembered against the account", async () => {
      fresh();
      reset();
      await both("creds", { best: "acc" });
      await open({ git: [{ match: "", stdout: "" }] });
      const [b] = await both("node.createRun", { body: card });
      await read(b.ok);
      push(assistant("a", { type: "tool_use", id: "t", name: "Bash", input: { command: "git push" } }), user("b", { type: "tool_result", tool_use_id: "t", content: "The requested URL returned error: 403" }), result("z"));
      expect((await over(b.ok)).dispatchError).toBe("cloud_push_denied");
      expect((await state())[0].ok.refusal.accounts[0].account).toBe("acc");
    });

    test("permissions: answered once, a question for a person becomes a comment, a withdrawn one does not", async () => {
      const runId = await launched();
      push(ask("a", "r1", "Bash"), ask("b", "r2", "AskUserQuestion"), ask("c", "r3", "ExitPlanMode"), { type: "control_cancel_request", uuid: "d", request_id: "r3" }, ask("e", "r4", "Bash"), { type: "control_response", uuid: "f", response: { request_id: "r4" } });
      const [b] = await read(runId);
      expect(b.ok.comments).toHaveLength(1);
      await over(runId);
      expect(sameRequests().filter((r) => r.includes("control_response"))).toHaveLength(2);
    });

    test("silence stalls the session, an unanswered question does not; an API error reaches the lane", async () => {
      const deaf = () => ((r) => (r.body?.events?.[0]?.type === "control_response" ? [500, "x"] : undefined)) as Rules;
      const waiting = await launched({ stallMs: 90_000 }, deaf);
      push(ask("a", "r1", "Bash"));
      await read(waiting);
      await both("clock", { at: 9_000_000 });
      expect((await read(waiting))[0].ok.status).toBe("in_progress");
      const runId = await launched({ stallMs: 90_000 });
      push(said("m", "x"));
      await read(runId);
      await both("clock", { at: 1_090_000 });
      expect((await read(runId))[0].ok.status).toBe("in_progress");
      await both("clock", { at: 1_090_001 });
      expect((await over(runId)).dispatchError).toBe("cloud_session_stalled");
      const broken = await launched({}, () => (r) => (r.method === "GET" && r.path.includes("/events") ? [503, "down"] : undefined));
      expect((await read(broken))[0].error.status).toBe(503);
      await both("node.cancelRun", { runId: broken });
      await both("node.cancelRun", { runId: broken });
      sameRequests();
      saved();
    });

    test("the Mac bridge: its lines join the thread, a wrong token is refused, only its files come back", async () => {
      const runId = await launched({ bridge: true });
      expect(rust.api.created[0].events[0].data.message.content).toStartWith("## Bridge");
      push(said("m", "[[mac-bridge screenshot token=good url=https://e.com/1]] then [[mac-bridge screenshot token=bad url=https://e.com/2]]"));
      const [b, r] = await read(runId);
      expect(b.ok.comments).toHaveLength(3);
      const media = [b, r].map((x) => x.ok.comments.find((c: Any) => c.media).media[0]);
      for (const path of [media[1], join(rust.root, "x")]) await both("node.fetchMedia", { path });
      await both("node.cancelRun", { runId });
      expect((await state())[0].ok.ended).toEqual([card.originTaskId]);
      sameRequests();
    });

    test("after a restart the same card resumes its session, and another repository's words add a source", async () => {
      await both("env", { set: { TOPICS_CLOUD_COMPANION_REPOS: "acme/jarvis" } });
      const runId = await launched();
      expect(saved()).toContain("originUrl");
      await open({ real: false });
      expect((await both("node.createRun", (s: Side) => ({ body: local(s) })))[0].ok).toBe(runId);
      await state();
      await open({ real: false });
      await both("node.cancelRun", { runId });
      expect(saved()).toBe("{}");
      await both("node.createRun", (s: Side) => ({ body: { ...local(s), originTaskId: "2", description: "edit acme/jarvis too", baseBranch: " topics/x ", model: null, effort: null, gitIdentity: { name: "N", email: "n@e" } } }));
      expect(rust.api.created[1].session_context.sources).toHaveLength(2);
      sameRequests();
      await both("env", { set: { TOPICS_CLOUD_COMPANION_REPOS: null } });
      for (const s of sides()) put(s, "runs/state.json", "{ torn");
      await open({ real: false });
      await both("node.createRun", (s: Side) => ({ body: local(s) }));
      saved();
    });

    test("an origin that is not GitHub closes in review with the reason", async () => {
      fresh();
      reset();
      await open();
      const ids = await both("node.createRun", (s: Side) => ({ body: { ...card, originUrl: "https://gitlab.com/o/r" } }));
      const mine = { runId: ids[1].ok };
      await both("node.readRun", mine);
      expect((await both("node.readRun", mine))[0].ok.dispatchError).toBe("cloud_refused");
      await both("node.cancelRun", mine);
      expect(sameRequests()).toEqual([]);
    });

    test("one login: refused repository, refused account, spent quota, a network that fails", async () => {
      const launch = (reply: Reply) => () => ((r) => (r.path === "/v1/sessions" ? reply : undefined)) as Rules;
      const expected = ["cloud_repo", "cloud_account", "cloud_quota", null, null, "cloud_account", "cloud_account"];
      const all = [launch([400, "GitHub repository access check failed"]), launch([401, "x"]), launch([429, `usage limit ${"y".repeat(200)}`]), launch([500, "x"]), launch("drop"),
        () => ((r) => (r.path === "/v1/environment_providers" ? [403, "x"] : undefined)) as Rules, () => ((r) => (r.path === "/v1/environment_providers" ? [200, { environments: [] }] : undefined)) as Rules];
      for (const [i, rules] of all.entries()) {
        fresh();
        reset(rules);
        await both("clock", { at: 1_000_000 });
        await open();
        for (let round = 0; round < 2; round++) expect((await both("node.createRun", { body: card }))[0].error.reason).toBe(expected[i]!);
        const [b] = await state();
        expect(b.ok.notices.length).toBe([1, 1, 0, 0, 0, 1, 1][i]!);
        await both("node.noteRepo", { slug: "o/r" });
        // Another login voids what was known of the first, and the same one proves itself again.
        await both("creds", { best: "acc-2" });
        await both("clock", { at: 1_200_000 });
        await both("node.probe", { everyMs: 0 });
        await state();
        await both("node.probe");
        await both("creds", { best: "acc" });
        await both("clock", { at: 1_000_000 + 7 * HOUR });
        await both("node.probe");
        await state();
        sameRequests();
      }
      await both("creds", { fail: "locked" });
      reset();
      await open();
      expect((await both("node.createRun", { body: card }))[0].error.reason).toBe("cloud_setup");
      await state();
      await both("creds", { best: "acc" });
    });

    test("several accounts: each refusal moves to the next, and the card hears only the last", async () => {
      const who = (r: Req) => r.auth.replace("Bearer bearer-", "");
      const rotation = { accounts: accounts.map((name, i) => ({ name, label: null, priority: 2 - i })), quotas: { a: { fiveHour: 1, sevenDay: 1 }, b: { fiveHour: 1, sevenDay: 1 } } };
      const refuse = (answers: Record<string, Reply>) => () => ((r) => (r.path === "/v1/sessions" ? answers[who(r)] : undefined)) as Rules;
      const repo: Reply = [400, "GitHub repository access check failed"];
      const cases: Array<[() => Rules, Any, Array<string | null | undefined>]> = [
        [refuse({}), {}, [undefined, undefined]],
        [refuse({ a: repo }), {}, [undefined, undefined]],
        [refuse({ a: repo, b: repo }), {}, ["cloud_repo", "cloud_repo"]],
        [refuse({ a: [429, "x"], b: repo }), {}, ["cloud_repo", "cloud_repo"]],
        [refuse({ a: repo, b: [429, "usage limit"] }), {}, ["cloud_quota", "cloud_repo"]],
        [refuse({ a: [401, "x"], b: [403, "x"] }), {}, ["cloud_quota", undefined]],
        [refuse({ a: [500, "x"] }), {}, [null, null]],
        [refuse({}), { choose: 1 }, [undefined, undefined, "cloud_wait"]],
        [refuse({ a: repo }), { choose: 1, waitReason: "pace" }, [undefined, "cloud_wait"]],
        [() => (r) => (r.path === "/v1/environment_providers" && who(r) === "a" ? [200, { environments: [] }] : undefined), {}, [undefined, undefined]],
      ];
      for (const [rules, extra, expected] of cases) {
        fresh();
        reset(rules);
        await both("clock", { at: 1_000_000 });
        await open({ rotation: structuredClone(rotation), ...extra });
        for (const [i, reason] of expected.entries()) {
          const [b] = await both("node.createRun", { body: { ...card, originTaskId: `card-${i}-xyz` } });
          expect(b.error?.reason).toBe(reason as never);
          await state();
        }
        sameRequests();
        saved();
      }
      // Fresh readings before the choice: a spent account is out.
      reset();
      fresh();
      await open({ rotation: { ...structuredClone(rotation), refreshed: { a: { fiveHour: 99, sevenDay: 1 }, b: { fiveHour: 97, sevenDay: 1 } } } });
      expect((await both("node.createRun", { body: card }))[0].error.reason).toBe("cloud_wait");
      expect(sameRequests()).toEqual([]);
    });

    test("the environment of a rotation, the weekly wall of one account", async () => {
      const rotation = { accounts: accounts.map((name) => ({ name, label: null, priority: 0 })), quotas: {} };
      const env = (replies: Record<string, Reply>) => () => ((r) => replies[r.auth.replace("Bearer bearer-", "")]) as Rules;
      for (const rules of [env({ a: [401, "x"] }), env({ a: [401, "x"], b: [403, "x"] }), env({ a: [500, "x"] })]) {
        reset(rules);
        await both("clock", { at: 1_000_000 });
        await open({ rotation });
        for (let i = 0; i < 2; i++) { await both("node.probe", { everyMs: 0 }); await state(); }
        await both("node.probe");
        sameRequests();
      }
      reset();
      await open({ rotation });
      for (const account of ["a", "b"]) await both("node.blockWeek", { account, why: "week", until: 5_000_000 });
      await state();
      await open();
      await both("node.blockWeek", { account: "a", why: "week", until: 5_000_000 });
    });

    test("the seats measured by the node, on a repository the cards showed", async () => {
      reset(() => (r, api) => (r.path === "/v1/sessions" && api.created.length >= 2 ? [429, "usage limit"] : undefined));
      await both("clock", { at: 1_000_000 });
      await open();
      await both("node.measure");
      await both("node.noteRepo", { slug: "o/r" });
      await both("node.measure");
      expect((await state())[0].ok.slots.measured).toBe(2);
      sameRequests(true);
      // The probe's own repository refused: nothing is learned about the seats.
      reset(() => (r) => (r.path === "/v1/sessions" ? [400, "GitHub repository access check failed"] : undefined));
      await open();
      await both("node.noteRepo", { slug: "o/r" });
      await both("node.measure");
      expect((await state())[0].ok.accounts[2][3]).not.toBeNull();
      await both("node.measure");
      sameRequests(true);
      await open({ real: false });
      await both("node.noteRepo", { slug: "o/r" });
      await both("node.measure");
    });
  });
});
