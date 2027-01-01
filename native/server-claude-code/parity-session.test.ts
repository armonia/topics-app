/**
 * @covers RUSTSRV-05
 * The `session` area in Rust (tracker, state, transcripts, census) held to what
 * Bun's modules did on the same inputs, recorded in `parity-session.cases.json`:
 * the same random scripts (results, rows, frames, and the calls made on the
 * ports of the server, attention among them) and every call Bun's own test
 * files made on the pure modules. Methods of the tracker are synchronous here,
 * as Bun's were: the driver is read through named pipes.
 *
 *   cargo build --release --manifest-path native/server-db/Cargo.toml
 *   cargo build --release --manifest-path native/server-claude-code/Cargo.toml --bin driver_session
 *   bun test ./native/server-claude-code/parity-session.test.ts
 */
import { drainMicrotasks } from "bun:jsc";
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test as bunTest } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { schemaOf } from "../chat-schema";
import { recordedCases } from "../recorded";

const DRIVER = join(import.meta.dir, "target/release/driver_session");

const scratch = mkdtempSync(join(tmpdir(), "parity-session-"));
const cases = recordedCases(import.meta.path, { scratch });

/** Key order is not part of an answer. */
const sorted = (v: any): any => Array.isArray(v) ? v.map(sorted)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
const sha = (value: unknown) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(sorted(JSON.parse(JSON.stringify(value ?? null)))).replaceAll(scratch, "{scratch}")).digest("hex").slice(0, 12);
/** What Bun answered. */
const bunSaid = <T = any>(key: string): T => cases.take<T>(key);
/** The test running: it names the answers that are not named by their arguments. */
let current = "";
/** The ports of the server Rust asked, with their arguments, in order. */
let asked: string[] = [];
const test = (name: string, fn: () => unknown, timeout?: number) => bunTest(name, () => { current = name; drains = 0; return fn() as Promise<void>; }, timeout);

// ── the pipe ────────────────────────────────────────────────────────────────
// Named pipes read and written synchronously: the tracker's methods are
// synchronous in Bun, and so must be their facades.

let pipe: { write(v: unknown): void; read(): any } | null = null;

function connect() {
  if (pipe) return pipe;
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-claude-code/Cargo.toml --bin driver_session`);
  const input = join(scratch, `in-${process.pid}`);
  const output = join(scratch, `out-${process.pid}`);
  execFileSync("mkfifo", [input, output]);
  const child = Bun.spawn(["sh", "-c", 'exec "$0" <"$1" >"$2"', DRIVER, input, output], { stderr: "inherit" });
  child.unref();
  const to = openSync(input, "w");
  const from = openSync(output, "r");
  let buffered = Buffer.alloc(0);
  const chunk = Buffer.alloc(1 << 16);
  pipe = {
    write(v) {
      const data = Buffer.from(`${JSON.stringify(v)}\n`);
      for (let at = 0; at < data.length;) at += writeSync(to, data, at);
    },
    read() {
      for (;;) {
        const nl = buffered.indexOf(10);
        if (nl >= 0) {
          const line = buffered.toString("utf8", 0, nl);
          buffered = buffered.subarray(nl + 1);
          return JSON.parse(line);
        }
        const n = readSync(from, chunk, 0, chunk.length, null);
        if (n === 0) throw new Error("the Rust driver is gone");
        buffered = Buffer.concat([buffered, chunk.subarray(0, n)]);
      }
    },
  };
  return pipe;
}

type Ports = (name: string, args: any[], id: number) => unknown;

let busy = false;

function* conversation(message: unknown): Generator<any, any, { ret?: unknown; err?: string }> {
  const p = connect();
  p.write(message);
  for (;;) {
    const reply = p.read();
    if (!("call" in reply)) return reply.result;
    p.write(yield reply);
  }
}

const refused = (e: unknown) => ({ err: String((e as Error)?.message ?? e) });

/** A promise that needs no I/O settles here, without giving up the loop. */
function settledNow(p: Promise<unknown>): { value: unknown } | null {
  drainMicrotasks();
  if (Bun.peek.status(p) === "pending") return null;
  const value = Bun.peek(p);
  if (Bun.peek.status(p) === "rejected") throw value;
  return { value };
}

/** Also legal while an asynchronous one waits on a port: the driver serves it from there. */
function request(message: object, ports?: Ports): any {
  const talk = conversation(message);
  let step = talk.next();
  while (!step.done) {
    let answer;
    try {
      let ret = ports!(step.value.call, step.value.args, step.value.id);
      if (ret instanceof Promise) {
        const settled = settledNow(ret);
        if (!settled) throw new Error(`asynchronous port in a synchronous call: ${step.value.call}`);
        ret = settled.value;
      }
      answer = { ret: ret ?? null };
    } catch (e) { answer = refused(e); }
    step = talk.next(answer);
  }
  return step.value;
}

/** Like `request`, and gives up the loop at the ports that do in Bun: a hook can land there. */
async function requestAsync(message: object, ports: Ports): Promise<any> {
  while (busy) await Bun.sleep(1);
  const talk = conversation(message);
  let step = talk.next();
  while (!step.done) {
    let answer;
    try {
      let ret = ports(step.value.call, step.value.args, step.value.id);
      if (ret instanceof Promise) {
        const settled = step.value.call === "readTailWindow" ? null : settledNow(ret);
        if (settled) ret = settled.value;
        else {
          busy = true;
          ret = await ret;
        }
      }
      answer = { ret: ret ?? null };
    } catch (e) { answer = refused(e); }
    step = talk.next(answer);
  }
  busy = false;
  return step.value;
}

/** A `FileHandle` whose reads need no loop, so the real `readTailWindow` finishes in place. */
function syncHandle(path: string) {
  const fd = openSync(path, "r");
  return {
    handle: { read: async (buf: Buffer, offset: number, length: number, position: number) => ({ bytesRead: readSync(fd, buf, offset, length, position), buffer: buf }) },
    close: () => closeSync(fd),
  };
}

// ── the tracker ─────────────────────────────────────────────────────────────

let trackers = 0;
let drains = 0;

/** Ports the script itself answers, and the plain listing of a folder: asked live. */
const isLive = (name: string) => name.startsWith("sink.") || ["subject", "ptyIdleMs", "locallyDriven", "neighbours"].includes(name);

/** Bun's database is often `:memory:`: a file holds its rows for the driver. */
function mirror(source: Database) {
  const path = join(scratch, `mirror-${process.pid}-${trackers}-${Math.random().toString(36).slice(2)}.db`);
  const file = new Database(path);
  file.run("PRAGMA journal_mode = WAL");
  const schema = (source.query("SELECT sql FROM sqlite_master WHERE name = 'claude_code_sessions'").get() as { sql: string }).sql;
  file.run(schema.replace(/,\s*FOREIGN KEY[^)]*\)\s*REFERENCES[^)]*\)( ON DELETE CASCADE)?/i, ""));
  const rows = (db: Database) => db.query("SELECT rowid AS _row, * FROM claude_code_sessions ORDER BY rowid").all() as Array<Record<string, any>>;
  let before: Array<Record<string, any>> = [];
  return {
    path,
    /** Bun's rows into the file. */
    pull() {
      before = rows(source);
      const have = rows(file);
      if (JSON.stringify(have) === JSON.stringify(before)) return;
      file.transaction(() => {
        file.run("DELETE FROM claude_code_sessions");
        for (const row of before) {
          const keys = Object.keys(row).filter((k) => k !== "_row");
          file.query(`INSERT INTO claude_code_sessions (rowid, ${keys.join(",")}) VALUES (?, ${keys.map(() => "?").join(",")})`).run(row._row, ...keys.map((k) => row[k]));
        }
      })();
    },
    /** What the driver changed back into Bun's database. */
    push() {
      const old = new Map(before.map((r) => [r._row, r]));
      for (const row of rows(file)) {
        const was = old.get(row._row);
        const keys = Object.keys(row).filter((k) => k !== "_row" && was && was[k] !== row[k]);
        if (keys.length) source.query(`UPDATE claude_code_sessions SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE rowid = ?`).run(...keys.map((k) => row[k]), row._row);
      }
      before = rows(source);
    },
  };
}

function rustTracker(opts: any) {
  const id = ++trackers;
  const db = mirror(opts.db);
  const now: () => number = opts.now ?? Date.now;
  const sink = opts.importSink;
  const subjectOfSession = opts.attentionSubject ?? ((s: any) => `rust${id}:${s.sessionKey ?? s.claudeSessionId}`);

  const ports: Ports = (name, a) => {
    if (!isLive(name)) {
      const key = `port ${name} ${sha(a)}`;
      asked.push(key);
      return bunSaid(key);
    }
    switch (name) {
      case "neighbours": {
        try {
          return readdirSync(dirname(a[0])).filter((f) => f.endsWith(".jsonl")).map((f) => join(dirname(a[0]), f)).map((p) => [p, statSync(p).mtimeMs]);
        } catch { return []; }
      }
      case "sink.getLastMessageId": return sink.getLastMessageId(a[0]);
      case "sink.appendMessages": return sink.appendMessages(a[0], a[1]);
      case "sink.resolveToolResult": return sink.resolveToolResult(a[0], a[1], a[2], a[3]);
      case "sink.topicIdForSessionKey": return sink.topicIdForSessionKey(a[0]);
      case "sink.announceThreadChanged": return sink.announceThreadChanged?.(a[0]);
      case "subject": try { return subjectOfSession({ sessionKey: a[0], claudeSessionId: a[1] }); } catch { return null; }
      case "ptyIdleMs": return opts.ptyIdleMs?.(a[0]) ?? null;
      case "locallyDriven": return opts.isSessionLocallyDriven?.(a[0]) ?? false;
      default: throw new Error(`unknown port ${name}`);
    }
  };

  const message = (op: string, extra: object = {}) => ({ op, id, now: now(), ...extra });
  const before = () => {
    db.pull();
    // What the attention store of the server said had no task left, an input of the tracker.
    for (const e of bunSaid<object[]>(`emptied ${current} ${drains++}`)) request(message("emptied", e), ports);
  };
  const deliver = (deferred: boolean) => {
    for (const frame of request(message("frames", { deferred }), ports) as object[]) opts.broadcast(frame);
  };
  let flush: ReturnType<typeof setTimeout> | null = null;
  const arrange = () => {
    flush ??= setTimeout(() => {
      flush = null;
      deliver(true);
    }, opts.coalesceWindowMs ?? 50);
  };
  const after = () => { db.push(); deliver(false); arrange(); };

  const call = (op: string, extra: object = {}) => {
    before();
    const r = request(message(op, extra), ports);
    after();
    return r;
  };
  const callAsync = async (op: string, extra: object = {}) => {
    before();
    const r = await requestAsync(message(op, extra), ports);
    after();
    return r;
  };
  const runBackground = () => { call("background"); };

  before();
  request(message("new", {
    db: db.path, home: opts.homeDir ?? process.env.HOME, importSink: !!sink,
    dedupWindowMs: opts.dedupWindowMs, rateLimitPerSec: opts.rateLimitPerSec, reaperConfig: opts.reaperConfig,
    forkStaleMs: opts.forkStaleMs, forkScanCooldownMs: opts.forkScanCooldownMs,
  }), ports);

  const at = (t?: number) => ({ now: t ?? now() });
  const interval = (every: number, sweep: () => unknown) => {
    const handle = setInterval(sweep, every);
    handle.unref?.();
    return () => clearInterval(handle);
  };
  const nullable = (v: any) => v ?? null;
  const tracker = {
    ingestHook: (payload: any, t?: number) => {
      const r = call("hook", { ...at(t), payload });
      if (r.throws) throw new TypeError(r.throws);
      return r;
    },
    notePtyCrash: (sid: string, code: number, t?: number) => call("ptyCrash", { sid, code, ...at(t) }),
    noteDormant: (sid: string, t?: number) => call("noteDormant", { sid, ...at(t) }),
    notePtyActivity: (sid: string, t?: number) => call("ptyActivity", { sid, ...at(t) }),
    noteWatchDelivered: (sid: string, t?: number) => call("watchDelivered", { sid, ...at(t) }),
    ingestTranscriptLine: (sid: string, line: string, t?: number) => call("line", { sid, line, ...at(t) }),
    registerTerminalSession: (sid: string, o: { cwd?: string; now?: number } = {}) => {
      call("register", { sid, cwd: o.cwd, ...at(o.now) });
      setTimeout(runBackground, 0);
    },
    dropTerminalSession: (sid: string) => { call("drop", { sid }); },
    reapOnce: (t?: number) => call("reap", at(t)),
    listSessions: () => call("list"),
    getSession: (sid: string) => nullable(call("get", { sid })),
    getSessionByKey: (sid: string) => nullable(call("getByKey", { sid })),
    recoverFromJsonl: (t?: number) => callAsync("recover", at(t)),
    tailOnce: (t?: number) => callAsync("tail", at(t)),
    catchUpsSettled: async () => { call("background"); },
    importOnce: (t?: number) => callAsync("import", at(t)),
    syncImportOffsetToEnd: (sid: string) => call("syncImport", { sid }),
    startJsonlTail: (every = 1_500) => interval(every, () => void tracker.tailOnce()),
    startImportSweep: (every = 1_500) => (sink ? interval(every, () => void tracker.importOnce()) : () => {}),
    startReaper: (every = 30_000) => interval(every, () => tracker.reapOnce()),
  };
  return tracker;
}

// ── the pure modules ────────────────────────────────────────────────────────

const ask = (op: string, extra: object = {}, ports?: Ports) => request({ op, ...extra }, ports);

/** `prev` itself when nothing moved; no `importOffset` key the input did not have. */
function step(op: string, prev: any, extra: object = {}) {
  const r = ask(op, { prev, ...extra });
  if (r.throws) throw new TypeError(r.throws);
  if (!r.moved) return prev;
  if (!("importOffset" in prev)) delete r.state.importOffset;
  return r.state;
}

const rustState = {
  applyHook: (p: any, hook: any, now: number, o: any = {}) => step("applyHook", p, { hook, now, counting: o.countingTasks }),
  applyStaleHook: (p: any, hook: any, now: number, o: any = {}) => step("applyStaleHook", p, { hook, now, counting: o.countingTasks }),
  settleWatching: (p: any, counting: number, drained: boolean, now: number) => step("settleWatching", p, { counting, drained, now }),
  applyJsonlEvent: (p: any, event: any, now: number) => step("applyJsonl", p, { event, now }),
  reapStaleSession: (p: any, now: number, config?: any, idle: number | null = null) => step("reapState", p, { now, config, idle }),
  markPtyCrash: (p: any, code: number, now: number) => step("crash", p, { code, now }),
  markDormant: (p: any, now: number) => step("dormant", p, { now }),
  reviveOnPtyActivity: (p: any, now: number) => step("revive", p, { now }),
  makeInitialState: (sid: string, sessionKey: string | null, now: number, jsonlPath?: string) => {
    const s = ask("initialState", { sid, sessionKey, now, jsonlPath });
    delete s.importOffset;
    return s;
  },
  newSessionFromByteZero: (p: any, next: any, hook: any) => {
    const r = ask("newSession", { prev: p, next, hook });
    return r.jsonlOffset === next.jsonlOffset ? next : { ...next, jsonlOffset: r.jsonlOffset };
  },
  parseJsonlLine: (line: string) => ask("parseLine", { line }),
  opensTurn: (event: any) => ask("opensTurn", { event }),
  deriveTranscriptPath: (home: string, cwd: string, sid: string) => ask("derivePath", { home, cwd, sid }),
  splitJsonlChunk: (chunk: string) => ask("split", { chunk }),
};

const fakeFs = (fs: any): Ports => (name, a) => {
  if (name === "projectDirName") return bunSaid(`port projectDirName ${sha(a)}`);
  if (name === "fs.readdir") return fs.readdir(a[0]);
  if (name === "fs.stat") return fs.stat(a[0]);
  return fs.readTail(...a);
};

function rustScan(o: any) {
  const projectIds = Object.fromEntries(o.candidatePaths.map((p: string) => [p, o.projectIdFor(p)]));
  return ask("scan", {
    home: process.env.HOME, projectsDir: o.projectsDir, known: [...o.knownSessionIds], candidates: o.candidatePaths,
    projectIds, worktreeRoot: o.worktreeRoot, windowMs: o.windowMs, activeMs: o.activeMs, nowMs: o.nowMs, fakeFs: !!o.fs,
  }, fakeFs(o.fs));
}

function rustResumable(o: any) {
  const message = {
    op: "resumable", home: process.env.HOME, project: o.projectPath, owned: [...o.ownedSessionIds], before: o.before,
    pageSize: o.pageSize, projectsDir: o.projectsDir, nowMs: o.nowMs, activeMs: o.activeMs, fakeFs: !!o.fs,
  };
  return requestAsync(message, fakeFs(o.fs));
}

const rust = {
  external: {
    parseTranscriptFacts: (text: string) => ask("facts", { text }),
    resolveOwningProject: (cwd: string, candidates: string[]) => ask("owningProject", { cwd, candidates }),
  },
  resumable: { parseTranscriptTitle: (text: string) => ask("title", { text }) },
};

/** Every call Bun's own tests of these modules made on the pure functions, with what came out (brotli, base64). */
type PureCall = { fn: string; args: any[]; result?: unknown; throws?: string };
function pureCalls(): PureCall[] {
  return JSON.parse(brotliDecompressSync(Buffer.from(bunSaid<string>("bun test calls"), "base64")).toString("utf8"));
}

// ── the same script as on Bun ───────────────────────────────────────────────

const T0 = 1_700_000_000_000;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

function freshDb(path: string): Database {
  rmSync(path, { force: true });
  const db = new Database(path);
  db.run("PRAGMA journal_mode = WAL");
  // The real table, without the topic each row hangs off.
  for (const sql of schemaOf("claude_code_sessions").filter((x) => /^CREATE TABLE/i.test(x))) db.run(sql.replace(/,\s*FOREIGN KEY[^)]*\)\s*REFERENCES[^)]*\)( ON DELETE CASCADE)?/i, ""));
  return db;
}

function seed(db: Database, key: string, sid: string, jsonl: string | null = null, extra: Record<string, unknown> = {}) {
  const iso = new Date(T0).toISOString();
  const row: Record<string, unknown> = { session_key: key, claude_session_id: sid, created_at: iso, updated_at: iso, phase: "starting", phase_updated_at: iso, jsonl_path: jsonl, ...extra };
  const keys = Object.keys(row);
  db.query(`INSERT INTO claude_code_sessions (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...(keys.map((k) => row[k]) as never[]));
}

function random(seedValue: number) {
  let a = seedValue;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]! };
}
type Rng = ReturnType<typeof random>;

const TOOLS = [
  { tool_name: "Bash", tool_input: { command: "make" } },
  { tool_name: "Bash", tool_input: { command: "sleep 9", run_in_background: true }, tool_response: { backgroundTaskId: "b1", stdout: "" } },
  { tool_name: "Agent", tool_input: { description: "d", run_in_background: true }, tool_response: { isAsync: true, status: "async_launched", agentId: "a1" } },
  { tool_name: "Monitor", tool_input: { command: "tail -f x" }, tool_response: "Monitor started, task m1" },
  { tool_name: "CronCreate", tool_input: { cron: "1 1 1 1 *", prompt: "p" }, tool_response: { id: "c1", recurring: false } },
  { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which one?" }] } },
  { tool_name: "ExitPlanMode", tool_input: { plan: "  " } },
  { tool_name: "mcp__topics__ask_user_question", tool_input: { questions: [] } },
  { tool_name: "Edit", tool_input: { "2": 1.5, "1": [1e21, "é😀"], path: "a" } },
  {},
] as const;

const NOTICE = "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>";
const NOTICE_A = "<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>t2</tool-use-id>\n<status>failed</status>\n</task-notification>";

function randomLine(r: Rng, t: number): string {
  const timestamp = r.int(8) === 0 ? undefined : new Date(t - r.int(4000) + 1000).toISOString();
  const content = r.pick([
    { type: "user", message: { content: "hello" } },
    { type: "user", message: { content: [{ type: "text", text: "  <command-name>/x" }] } },
    { type: "user", isMeta: true, turnOrigin: "cron", message: { content: "tick" } },
    { type: "user", message: { content: "[Request interrupted by user]" } },
    { type: "user", isCompactSummary: true, message: { content: "s" } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "hi" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: r.pick(["Read", "AskUserQuestion", ""]), input: { a: 1 } }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t2" }] } },
    { type: "summary", summary: "x" },
    { type: "queue-operation", operation: "enqueue", content: r.pick([NOTICE, NOTICE_A]) },
    { type: "queue-operation", operation: "remove", content: r.pick([NOTICE, NOTICE_A]) },
    { type: "user", origin: { kind: "task-notification" }, message: { content: r.pick([NOTICE, NOTICE_A]) } },
  ]);
  if (r.int(20) === 0) return r.pick(["not json", "[1,2]", "7", "null", "   ", '{"type":"user","message":{"content":"\\ud800"}}']);
  return JSON.stringify({ ...content, timestamp });
}

function randomHook(r: Rng, sid: string, t: number, home: string) {
  const event = r.pick([
    "SessionStart", "UserPromptSubmit", "UserPromptSubmit", "PreToolUse", "PreToolUse", "PreToolUse", "PostToolUse", "PostToolUse", "PostToolUse",
    "Notification", "Stop", "Stop", "Stop", "SubagentStop", "MonitorArmed", "MonitorClosed", "SessionEnd", "Nope",
  ]);
  const hook: Record<string, unknown> = { hook_event_name: event, session_id: r.int(30) === 0 ? r.pick(["", "ghost", undefined, 7]) : sid };
  if (event === "PreToolUse" || event === "PostToolUse") Object.assign(hook, r.pick(TOOLS), r.int(5) ? { tool_use_id: `t${r.int(5)}` } : {});
  if (event === "Notification") Object.assign(hook, r.pick([
    { message: "waiting" }, { title: "Permission needed", message: "run?" }, { title: "Approve plan" }, { title: "approval to write" },
    { permission_request: { kind: "Bash", prompt: "rm?" } }, { permission_request: { prompt: 5 } }, { permission_request: { kind: 3 } }, { permission_request: {}, title: 4 },
  ]));
  if (event === "SessionStart") Object.assign(hook, r.pick([{}, { source: "startup" }, { source: "resume" }]), r.int(3) ? { transcript_path: join(home, r.pick(["x.jsonl", "y.jsonl", "missing.jsonl"])) } : {});
  if (r.int(3) === 0) hook.fired_at = r.pick([t - r.int(3000), String(t - r.int(3000)), t + 10_000, "soon"]);
  return hook;
}

interface Trace { steps: unknown[] }

async function script(seedValue: number, root: string): Promise<Trace> {
  const r = random(seedValue);
  rmSync(root, { recursive: true, force: true });
  const home = join(root, "home");
  const cwd = "/work/pro_ject a";
  mkdirSync(join(home, ".claude/projects/-work-pro-ject-a"), { recursive: true });
  const at = (p: string, mtime: number) => utimesSync(p, mtime / 1000, mtime / 1000);
  for (const [name, body] of [["x.jsonl", "x\n"], ["y.jsonl", ""]] as const) writeFileSync(join(home, name), body);
  const sessions = ["s-row1", "s-row2", "s-term1", "s-term2"];
  const paths: Record<string, string> = {};
  for (const sid of sessions) paths[sid] = sid.startsWith("s-row") ? join(home, `${sid}.jsonl`) : rustState.deriveTranscriptPath(home, cwd, sid);
  writeFileSync(paths["s-row1"]!, "");
  writeFileSync(paths["s-term2"]!, `${JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: new Date(T0 - 5000).toISOString(), content: NOTICE })}\n`);
  at(paths["s-term2"]!, T0 - 100_000);

  const db = freshDb(join(root, "db.sqlite"));
  seed(db, "topic:one", "s-row1", paths["s-row1"]!, { import_offset: r.int(2) ? 0 : null });
  seed(db, "topic:two", "s-row2", null, r.int(2) ? { phase: "weird", pending_approval_json: "{bad", last_tool_json: "null", phase_updated_at: null, last_hook_at: "2023-11-14 22:13:20" } : {});

  let clock = T0;
  const frames: unknown[] = [];
  const messages: unknown[] = [];
  const idle: Record<string, number> = {};
  let driven = false;
  const tracker = rustTracker({
    db, homeDir: home, now: () => clock, coalesceWindowMs: 1, rateLimitPerSec: 6,
    broadcast: (m: unknown) => frames.push(JSON.parse(JSON.stringify(m))),
    attentionSubject: (s: { sessionKey: string | null; claudeSessionId: string }) => s.sessionKey ?? `terminal:${s.claudeSessionId}`,
    ptyIdleMs: (sid: string) => idle[sid] ?? null,
    isSessionLocallyDriven: () => driven,
    importSink: {
      getLastMessageId: () => (messages.length ? "last" : null),
      appendMessages: (k: string, m: unknown[]) => { messages.push(["append", k, m]); },
      resolveToolResult: (...a: unknown[]) => { messages.push(["resolve", ...a]); },
      topicIdForSessionKey: (k: string) => (k === "topic:one" ? "T1" : null),
      announceThreadChanged: (k: string) => { messages.push(["announce", k]); },
    },
  });
  tracker.registerTerminalSession("s-term1", { cwd, now: clock });
  tracker.registerTerminalSession("s-term2", { cwd, now: clock });
  await tracker.catchUpsSettled();

  const steps: unknown[] = [];
  const settle = () => Bun.sleep(4);
  for (let i = 0; i < 140; i++) {
    clock += r.pick([0, 30, 200, 200, 1500, 1500, 6000]) + (r.int(25) === 0 ? r.pick([61_000, 700_000, 4_000_000]) : 0);
    const sid = r.pick(sessions);
    const subject = sid === "s-row1" ? "topic:one" : sid === "s-row2" ? "topic:two" : `terminal:${sid}`;
    const op = r.pick(["hook", "hook", "hook", "hook", "hook", "hook", "line", "line", "append", "tail", "reap", "crash", "dormant", "activity", "watch", "register", "drop", "import", "sync", "recover", "snapshot"]);
    let result: unknown = null;
    if (op === "hook") {
      try { result = tracker.ingestHook(randomHook(r, sid, clock, home), clock); } catch (e) { result = { throws: (e as Error).constructor.name }; }
    } else if (op === "line") result = tracker.ingestTranscriptLine(sid, randomLine(r, clock), clock);
    else if (op === "append") {
      const path = paths[sid]!;
      appendFileSync(path, Array.from({ length: 1 + r.int(4) }, () => `${randomLine(r, clock)}\n`).join("") + (r.int(4) ? "" : '{"type":"assist'));
      at(path, clock);
    } else if (op === "tail") result = await tracker.tailOnce(clock);
    else if (op === "recover") result = await tracker.recoverFromJsonl(clock);
    else if (op === "reap") {
      if (r.int(2)) idle[sid] = r.pick([0, 700_000]); else delete idle[sid];
      result = tracker.reapOnce(clock);
    } else if (op === "crash") result = tracker.notePtyCrash(sid, r.int(3), clock);
    else if (op === "dormant") result = tracker.noteDormant(sid, clock);
    else if (op === "activity") result = tracker.notePtyActivity(sid, clock);
    else if (op === "watch") result = tracker.noteWatchDelivered(sid === "s-row2" ? "topic:two" : "topic:one", clock);
    else if (op === "register") {
      tracker.registerTerminalSession(sid, r.int(2) ? { cwd, now: clock } : { now: clock });
      await tracker.catchUpsSettled();
    } else if (op === "drop") { if (r.int(3) === 0) tracker.dropTerminalSession(sid); }
    else if (op === "import") { driven = r.int(4) === 0; result = await tracker.importOnce(clock); }
    else if (op === "sync") result = tracker.syncImportOffsetToEnd("topic:one");
    // The snapshot changed the attention store of the server: what it consumes is still drawn.
    else if (op === "snapshot" && subject.startsWith("topic:")) r.int(2);
    await settle();
    // The attention store is the server's: Rust is held on the calls it makes on it (`asked`).
    steps.push(JSON.parse(JSON.stringify({
      i, op, sid, result,
      state: tracker.getSession(sid),
      rows: db.query("SELECT * FROM claude_code_sessions ORDER BY session_key").all(),
      frames: frames.splice(0),
      messages: messages.splice(0),
    })));
  }
  await Bun.sleep(10);
  steps.push({ list: JSON.parse(JSON.stringify(tracker.listSessions())), byKey: tracker.getSessionByKey("topic:one"), frames: frames.splice(0) });
  // Message ids and times minted by the other owners' code, not by the area.
  return { steps: JSON.parse(JSON.stringify(steps).replace(/"timestamp":"[^"]*"/g, '"timestamp":"-"').replace(UUID, "-")) };
}

function differential() {
  const root = join(scratch, "script");

  test("the pure modules answer every call Bun's own tests made as Bun did", () => {
    const calls = pureCalls();
    expect(calls.length).toBeGreaterThan(200);
    for (const c of calls) {
      // A `null` left where a caller passed `undefined` is that default.
      const args = [...c.args];
      while (args.length && args.at(-1) === null) args.pop();
      let got: unknown;
      let threw: string | undefined;
      try { got = (rustState as any)[c.fn] ? (rustState as any)[c.fn](...args) : (rust.external as any)[c.fn]?.(...args) ?? (rust.resumable as any)[c.fn](...args); }
      catch (e) { threw = (e as Error).constructor.name; }
      expect({ fn: c.fn, args: c.args, threw, got: sorted(JSON.parse(JSON.stringify(got ?? null))) }).toEqual({ fn: c.fn, args: c.args, threw: c.throws, got: sorted(c.result ?? null) });
    }
  }, 60_000);

  describe("random scripts give the same results, rows, frames and attention", () => {
    for (let seedValue = 1; seedValue <= 24; seedValue++) {
      test(`seed ${seedValue}`, async () => {
        asked = [];
        const mine = await script(seedValue, root);
        const want = bunSaid<string[]>(`trace ${seedValue}`);
        for (const [i, got] of mine.steps.entries()) {
          expect({ i, got, same: sha(got) === want[i] }).toEqual({ i, got, same: true });
        }
        expect(mine.steps.length).toBe(want.length);
        expect(asked.map((k) => k.slice(5)).join("\n")).toBe(bunSaid(`ports of ${seedValue}`));
      }, 60_000);
    }
  });

  test("an adopted session follows its fork and imports from it, the same way", async () => {
    const run = async () => {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      const parent = join(root, "parent.jsonl");
      const child = join(root, "0b9c-child.jsonl");
      const line = (uuid: string, type: string, text: string) => `${JSON.stringify({ type, uuid, timestamp: new Date(T0).toISOString(), message: { role: type, content: [{ type: "text", text }] } })}\n`;
      const history = line("u1", "user", "question") + line("u2", "assistant", "answer");
      writeFileSync(parent, history);
      writeFileSync(child, history + line("u3", "user", "and then ".repeat(20)));
      utimesSync(parent, T0 / 1000 - 100, T0 / 1000 - 100);
      utimesSync(child, T0 / 1000 - 1, T0 / 1000 - 1);
      const db = freshDb(join(root, "db.sqlite"));
      seed(db, "topic:one", "parent", parent, { import_offset: Buffer.byteLength(history) });
      const log: unknown[] = [];
      const tracker = rustTracker({
        db, now: () => T0 + 20_000, coalesceWindowMs: 1, broadcast: (m: unknown) => log.push(m),
        importSink: {
          getLastMessageId: () => null,
          appendMessages: (_k: string, m: unknown) => log.push(["append", m]),
          resolveToolResult: () => {},
          topicIdForSessionKey: () => "T1",
        },
      });
      log.push(await tracker.importOnce(T0 + 20_000));
      log.push(await tracker.importOnce(T0 + 21_000));
      await Bun.sleep(5);
      log.push(db.query("SELECT * FROM claude_code_sessions").all());
      return JSON.parse(JSON.stringify(log).replace(/"timestamp":"[^"]*"/g, '"timestamp":"-"').replace(UUID, "-"));
    };
    const a = bunSaid("fork");
    expect(JSON.stringify(a)).toContain("0b9c-child");
    expect(await run()).toEqual(a);
  }, 30_000);

  test("lines, dates, titles and facts parse alike", () => {
    const r = random(7);
    const lines = [
      ...Array.from({ length: 400 }, () => randomLine(r, T0)),
      '{"type":"assistant","message":{"content":[{"type":"tool_use","input":{"b":1,"a":2}}]},"timestamp":"2026-01-02T03:04:05.123456+02:30"}',
      '{"type":"user","message":"text","timestamp":5}', "{", "\u00a0\ufeff",
    ];
    const LONE = '{"type":"user","message":{"content":"\\ud800"}}';
    for (const line of lines) {
      // A Rust string cannot hold a lone surrogate: U+FFFD there, the same classification.
      if (line === LONE) {
        expect(rustState.parseJsonlLine(line).type).toBe(bunSaid("lone surrogate"));
        continue;
      }
      // A line with no time of its own takes the time it was read at.
      const b = bunSaid(`line ${sha(line.replace(/"timestamp":"[^"]*"/, ""))}`);
      const parsed = rustState.parseJsonlLine(line);
      expect([line, parsed]).toEqual([line, b]);
      if (b) expect(rustState.opensTurn(b)).toBe(bunSaid(`opens ${sha(b)}`));
    }
    for (const text of [
      "2026-01-02T03:04:05.007Z", "2026-01-02T03:04:05Z", "2026-01-02T03:04Z", "2026-01-02", "2026-01", "2026", "2026-01-02 03:04:05",
      "2026-01-02T03:04:05", "2026-01-02T24:00:00Z", "2026-13-01T00:00:00Z", "2026-01-02T03:04:05.1Z", "2026-01-02T03:04:05-0130",
      "+002026-01-02T03:04:05Z", "1969-12-31T23:59:59.999Z", "", "nope", "2026-01-02T03Z", "2026-01-02T03:04:05.Z",
    ]) {
      // Without an offset a date reads in the zone of the process: UTC here, as under `bun test`.
      const ms = Date.parse(text);
      expect([text, ask("dateParse", { text })]).toEqual([text, Number.isNaN(ms) ? null : ms]);
    }
    const records = [
      { type: "custom-title", customTitle: "  Mine  " }, { type: "ai-title", aiTitle: "Generated" }, { type: "custom-title", customTitle: " " },
      { type: "last-prompt", lastPrompt: `why\n\n does\u2028 ${"é".repeat(100)}` }, { type: "last-prompt", lastPrompt: "short" },
      { cwd: "/a/b", gitBranch: "main", entrypoint: "cli" }, { cwd: "relative", gitBranch: "no" }, { cwd: "/c", isSidechain: true },
      { permissionMode: "plan" }, { gitBranch: "old", entrypoint: "sdk-cli" }, { type: "user" },
    ];
    for (let i = 0; i < 300; i++) {
      const text = Array.from({ length: r.int(6) }, () => (r.int(10) === 0 ? "{broken" : JSON.stringify(r.pick(records)))).join("\n");
      expect(rust.external.parseTranscriptFacts(text)).toEqual(bunSaid(`facts ${sha(text)}`));
      expect(rust.resumable.parseTranscriptTitle(text)).toEqual(bunSaid(`title ${sha(text)}`));
    }
    for (const [cwd, candidates] of [["/a/b/c", ["/a", "/a/b/", "/a/bb", "rel"]], ["/a/bb", ["/a/b"]], ["/a/../x", ["/x"]], ["/q", ["/"]]] as const) {
      expect(rust.external.resolveOwningProject(cwd, [...candidates])).toEqual(bunSaid(`owner ${cwd}`));
    }
  });

  test("the census and the resume pages of a real folder are equal", async () => {
    const projects = join(scratch, "projects");
    const r = random(3);
    const now = 1_790_000_000_000;
    for (const folder of ["-w-app", "-w-app-sub", "-w-app2", "-other"]) {
      mkdirSync(join(projects, folder), { recursive: true });
      for (let i = 0; i < 8; i++) {
        const path = join(projects, folder, `${folder}-${i}.jsonl`);
        const cwd = folder === "-w-app2" ? "/w/app2" : folder === "-other" ? "/other" : "/w/app";
        const body = i === 0 ? "" : `${"x".repeat(r.pick([0, 70_000]))}\n${JSON.stringify({ cwd, gitBranch: "b", isSidechain: i === 3 })}\n${JSON.stringify({ type: "ai-title", aiTitle: `t${i}` })}\n`;
        writeFileSync(path, body);
        // Sub-millisecond mtimes on some, equal ones on others: both reach the cursor.
        const when = i % 3 === 0 ? now - 60_000 : now - 500 + i * 7 + folder.length + 0.123456;
        utimesSync(path, when / 1000, when / 1000);
      }
    }
    writeFileSync(join(projects, "-w-app", "notes.txt"), "x");
    const scan = { projectsDir: projects, knownSessionIds: new Set(["-w-app-2"]), candidatePaths: ["/w/app", "/w"], projectIdFor: (p: string) => `id:${p}`, worktreeRoot: "/other", nowMs: now + 1000, activeMs: 30_000 };
    const census = bunSaid<any[]>("census");
    expect(census.length).toBeGreaterThan(5);
    const byPath = (a: any, b: any) => b.lastActivityMs - a.lastActivityMs || a.transcriptPath.localeCompare(b.transcriptPath);
    expect(rustScan(scan).sort(byPath)).toEqual(census.sort(byPath));
    let before: string | null = null;
    for (let page = 0; page < 8; page++) {
      const options = { projectPath: "/w/app", ownedSessionIds: new Set(["-w-app-1"]), before, pageSize: 3, projectsDir: projects, nowMs: now + 1000, activeMs: 30_000 };
      const a = bunSaid<any>(`page ${page}`);
      expect(await rustResumable(options)).toEqual(a);
      before = a.cursor;
      if (!before) break;
    }
    for (const cursor of ["", "abc", ":x", "0x10", "12:y", "Infinity", "1e3:z"]) {
      const options = { projectPath: "/w/app", ownedSessionIds: new Set<string>(), before: cursor, projectsDir: projects, nowMs: now };
      expect(await rustResumable(options)).toEqual(bunSaid(`cursor ${cursor}`));
    }
  }, 30_000);

  test("paths, chunks and the session signal", () => {
    for (const cwd of ["/a/b_c d+e@f~g.h", "/é/😀", ""]) expect(rustState.deriveTranscriptPath("/h", cwd, "s")).toBe(bunSaid(`derived ${cwd}`));
    for (const chunk of ["", "a", "a\n", "\n\nb\n\nc", "a\r\nb"]) expect(rustState.splitJsonlChunk(chunk)).toEqual(bunSaid(`split ${sha(chunk)}`));
    for (const env of [{}, { ANTHROPIC_API_KEY: "k" }, { CLAUDE_CODE_OAUTH_TOKEN: "" }, { HOME: "/h" }, { HOME: "" }]) {
      for (const has of [[], ["/h/.claude"], ["/d/.claude"]]) {
        const deps = { exists: (p: string) => has.includes(p), home: () => "/d" };
        expect(ask("signal", { env, homedir: "/d", existing: has })).toBe(bunSaid(`signal ${sha([env, has])}`));
      }
    }
  });
}

afterAll(() => rmSync(scratch, { recursive: true, force: true }));
differential();
