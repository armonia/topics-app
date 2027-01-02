/**
 * The Rust daemon and client held to what Bun's did on the same inputs
 * (`parity-bridge.cases.json`): the daemon frame for frame over a raw socket,
 * the client against it (resume after a client restart included) and the pure
 * rules on random inputs.
 *
 *   cargo build --release --manifest-path native/server-claude-code/Cargo.toml
 *   bun test ./native/server-claude-code/parity-bridge.test.ts
 *
 * Unix only: the daemons listen on socket files.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { brotliDecompressSync } from "node:zlib";
import { recordedCases } from "../recorded";

const REPO = resolve(import.meta.dir, "../..");
const BIN = process.env.TOPICS_BRIDGE_BIN_DIR ?? join(import.meta.dir, "target/release");
const RUST_DAEMON = join(BIN, "topics-ai-bridge");
const RUST_DRIVER = join(BIN, "driver_bridge");
for (const bin of [RUST_DAEMON, RUST_DRIVER]) {
  if (!existsSync(bin)) throw new Error(`no ${bin}: cargo build --release --manifest-path native/server-claude-code/Cargo.toml`);
}

const root = mkdtempSync(join(tmpdir(), "pb-"));
const cases = recordedCases(import.meta.path, { root, repo: REPO, bunPath: process.execPath });
/** What Bun answered. A long answer is held by its length and hash. */
const short = (value: unknown) => {
  const text = JSON.stringify(value ?? null).replaceAll(root, "{root}").replaceAll(REPO, "{repo}").replaceAll(process.execPath, "{bun}");
  return text.length <= 3000 ? value : { length: text.length, sha: new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16) };
};
/** What Bun answered. */
const bunSaid = <T = any>(key: string): T => cases.take<T>(key);

const children = new Set<ChildProcess>();
afterAll(() => {
  for (const c of children) c.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 10_000, what = "condition") => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
};
const b64 = (s: string) => Buffer.from(s, "base64").toString("utf8");

// ---------------------------------------------------------------- daemons

let seq = 0;

interface Daemon {
  dir: string;
  sock: string;
  store: string;
  proc: ChildProcess;
  said: () => string;
  exit: Promise<number | null>;
}

function launch(sock: string, store: string, env: Record<string, string> = {}, extra: string[] = []): Daemon {
  const proc = spawn(RUST_DAEMON, ["--socket", sock, "--store-dir", store, ...extra], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
  children.add(proc);
  let said = "";
  proc.stderr!.on("data", (d) => { said += d; });
  const exit = new Promise<number | null>((done) => proc.on("exit", (code) => { children.delete(proc); done(code); }));
  return { dir: store, sock, store, proc, said: () => said, exit };
}

async function startDaemon(env: Record<string, string> = {}, extra: string[] = ["--parent-pid", String(process.pid)]): Promise<Daemon> {
  const dir = join(root, `d${++seq}`);
  mkdirSync(join(dir, "store"), { recursive: true });
  const d = launch(join(dir, "s.sock"), join(dir, "store"), env, extra);
  d.dir = dir;
  await until(() => d.said().includes("Listening on"), 10_000, "the daemon");
  return d;
}

async function stopDaemon(d: Daemon): Promise<void> {
  d.proc.kill("SIGTERM");
  await d.exit;
}

// ---------------------------------------------------------------- raw socket

async function raw(sock: string) {
  const conn = net.connect(sock);
  await new Promise<void>((done, fail) => { conn.once("connect", () => done()); conn.once("error", fail); });
  const frames: any[] = [];
  createInterface({ input: conn }).on("line", (line) => frames.push(JSON.parse(line)));
  let read = 0;
  return {
    write: (data: string | Buffer) => conn.write(data),
    frames,
    /** Sends, then returns what arrived until the socket stays quiet. */
    async step(message: unknown, quiet = 250): Promise<any[]> {
      if (message !== null) conn.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
      let seen = -1;
      while (seen !== frames.length) {
        seen = frames.length;
        await sleep(quiet);
      }
      const out = frames.slice(read);
      read = frames.length;
      return out;
    },
    close: () => conn.destroy(),
  };
}

/** Pids, clocks and base64 made comparable. */
function normalizer() {
  const pids = new Map<number, string>();
  const walk = (value: any, key?: string): any => {
    if (Array.isArray(value)) return value.map((v) => walk(v));
    if (value && typeof value === "object") return Object.entries(value).map(([k, v]) => [k, walk(v, k)]);
    if (key === "pid" && typeof value === "number") {
      if (!pids.has(value)) pids.set(value, `P${pids.size + 1}`);
      return pids.get(value);
    }
    if ((key === "createdAt" || key === "lastDataAt") && typeof value === "number") return "T";
    if (key === "chunk") return b64(value);
    return value;
  };
  // Entries, not objects, so the key order is compared too.
  return (frames: any[]) => frames.map((f) => walk(f));
}

type Step = [message: unknown, quiet?: number];

async function transcript(steps: Step[], env: Record<string, string> = {}) {
  const d = await startDaemon(env);
  const c = await raw(d.sock);
  const norm = normalizer();
  const out: unknown[] = [];
  for (const [message, quiet] of steps) out.push({ sent: message, got: norm(await c.step(message, quiet)) });
  c.close();
  await stopDaemon(d);
  return out;
}

let transcripts = 0;
/** From the account database: Bun's `userInfo().homedir` is `$HOME` when that is set. */
const accountHome = execFileSync("sh", ["-c", 'eval echo "~$(id -un)"'], { encoding: "utf8" }).trim();
/** A daemon hands its children the account's own HOME, whatever `$HOME` says: `~` in what is compared. */
const masked = (value: unknown) => {
  const home = accountHome;
  return JSON.stringify(value).replaceAll(`${home}/`, "~/").replaceAll(`"${home}|`, '"~|').replaceAll(`|${home}\\n`, "|~\\n").replaceAll(`\\n${home}\\n`, "\\n~\\n");
};
/**
 * An end offset counts the bytes of the output, and that output can name the HOME
 * of the account: counted again on the masked text, once it is checked to be right.
 */
function offsetsMasked(raw: any[], masked: any[]) {
  const bytes = (rounds: any[]) => {
    const seen = new Map<string, number>();
    for (const round of rounds) for (const frame of round.got) {
      const f = Object.fromEntries(frame);
      if (f.type === "data") seen.set(f.id, (seen.get(f.id) ?? 0) + Buffer.byteLength(f.chunk));
    }
    return seen;
  };
  const [real, short] = [bytes(raw), bytes(masked)];
  for (const round of masked) for (const frame of round.got) {
    const f = Object.fromEntries(frame);
    if (f.type !== "exit" || f.endOffset !== real.get(f.id)) continue;
    frame.find((entry: [string, unknown]) => entry[0] === "endOffset")[1] = short.get(f.id);
  }
}
async function same(steps: Step[], env: Record<string, string> = {}) {
  const key = `frames ${transcripts++}`;
  // Step by step, as JSON keeps them.
  const raw = JSON.parse(JSON.stringify(await transcript(steps, env))) as Array<{ sent: any; got: any[] }>;
  const rounds = JSON.parse(masked(raw)) as Array<{ sent: any; got: any[] }>;
  if (steps.some(([m]) => JSON.stringify(m)?.includes("$HOME"))) offsetsMasked(raw, rounds);
  const theirs = bunSaid<unknown[]>(key);
  expect(rounds.length).toBe(theirs.length);
  for (const [i, round] of rounds.entries()) expect(short(round)).toEqual(theirs[i]);
  return rounds;
}

const spawnCat = (id: string, rid?: number) => ({ type: "spawn", id, cliPath: "cat", args: [], cwd: "/tmp", env: {}, ...(rid ? { rid } : {}) });
const sh = (id: string, script: string) => ({ type: "spawn", id, cliPath: "sh", args: ["-c", script], cwd: "/tmp", env: {} });

describe("daemon: the same frames as Bun's", () => {
  test("lines that are no request", async () => {
    await same([
      ["not json"], ['{"a":'], ["null"], ["5"], ["[]"], [{}], [{ type: "zzz", id: "a", rid: 7 }], [{ type: "zzz", rid: "r" }],
      [{ type: "list", rid: 1.5 }], [{ type: "list", rid: null }], [{ type: "list", rid: { a: 1 } }], [{ type: "ping" }],
      [{ type: "write", id: "nope", data: "x", rid: 2 }], [{ type: "attach", id: "nope", rid: 3 }], [{ type: "attach" }],
      [{ type: "kill", id: "nope" }], [{ type: "detach", id: "nope" }], [{ type: "signal", id: "nope" }],
    ]);
  }, 60_000);

  test("programs that cannot be started", async () => {
    await same([
      [{ type: "spawn", id: "x", cliPath: "/nonexistent/prog", args: [], cwd: "/tmp", env: {}, rid: 1 }, 500],
      [{ type: "spawn", id: "y", cliPath: "cat", args: [], cwd: "/nonexistent/dir", env: {} }, 500],
      [{ type: "spawn", id: "e", cliPath: "/etc/hostname", rid: 6 }, 500],
      [{ type: "spawn", id: "z", args: [], rid: 3 }],
      [{ type: "spawn", id: "w", cliPath: "", rid: 3 }],
      [{ type: "spawn", id: "v", cliPath: "cat", args: "str", rid: 5 }],
      [{ type: "list", rid: 7 }], [{ type: "attach", id: "x", rid: 8 }], [{ type: "kill", id: "x" }], [{ type: "list" }],
    ]);
  }, 60_000);

  test("a session: write, marks inside a line, replay offsets, resume, signal", async () => {
    await same([
      [spawnCat("topic:a/é😀", 1)],
      [{ type: "write", id: "topic:a/é😀", data: "abc" }],
      [{ type: "write", id: "topic:a/é😀", data: "def\nxyz\n", mark: "R1", rid: 2 }],
      [{ type: "write", id: "topic:a/é😀", data: "q\n", mark: "R2" }],
      [{ type: "write", id: "topic:a/é😀", data: 'lone \ud800 ok 😀\n' }],
      [{ type: "attach", id: "topic:a/é😀", fromOffset: 0, rid: 3 }],
      [{ type: "attach", id: "topic:a/é😀", fromOffset: 4 }],
      [{ type: "attach", id: "topic:a/é😀", fromOffset: -5 }],
      [{ type: "attach", id: "topic:a/é😀", fromOffset: 1e9 }],
      [{ type: "attach", id: "topic:a/é😀", fromOffset: 4294967299 }],
      [{ type: "attach", id: "topic:a/é😀", fromOffset: "7" }],
      [{ type: "write", id: "topic:a/é😀", rid: 4 }],
      [{ type: "write", id: "topic:a/é😀", data: 5, rid: 5 }],
      [spawnCat("topic:a/é😀", 6)],
      [{ type: "detach", id: "topic:a/é😀" }],
      [{ type: "write", id: "topic:a/é😀", data: "unheard\n" }],
      [{ type: "signal", id: "topic:a/é😀", signal: "NOPE" }],
      [{ type: "attach", id: "topic:a/é😀", fromOffset: 0 }],
      [{ type: "list" }],
      [{ type: "signal", id: "topic:a/é😀" }, 500],
      [{ type: "write", id: "topic:a/é😀", data: "x", rid: 9 }],
      [{ type: "list" }],
      [{ type: "spawn", cliPath: "cat", rid: 10 }], [{ type: "list" }],
    ]);
  }, 60_000);

  test("stderr, exit code, the late attach and the fresh child of a dead id", async () => {
    await same([
      [sh("s", "echo out; sleep 0.2; echo err >&2; sleep 0.2; exit 3"), 800],
      [{ type: "attach", id: "s", fromOffset: 2, rid: 1 }],
      [{ type: "write", id: "s", data: "x", rid: 2 }],
      [sh("s", "printf again"), 600],
      [{ type: "kill", id: "s" }],
      [{ type: "attach", id: "s" }],
    ]);
  }, 60_000);

  test("the environment of a child", async () => {
    await same([
      [{ type: "spawn", id: "env", cliPath: "sh", args: ["-c", 'echo "$HOME|$A|${B-unset}|$PATH|$LANG"'], cwd: "/tmp", env: { A: 5, B: null, PATH: "/custom", LANG: "it_IT.UTF-8" } }, 600],
      // One write: two came in two frames on a slow machine, and the path alone is not masked.
      [{ type: "spawn", id: "env2", cliPath: "sh", args: ["-c", 'printf "%s\\n%s\\n" "$LANG|$LC_CTYPE|$HOME" "$(pwd)"'], env: { LANG: "C", LC_ALL: "", LC_CTYPE: "C", HOME: "/sandbox" } }, 600],
    ]);
  }, 60_000);

  test("a kill: the successor is fresh, the dying child is mute, SIGKILL after the grace", async () => {
    await same([
      [sh("k", "trap '' TERM; echo up; while true; do sleep 0.1; done"), 500],
      [{ type: "kill", id: "k" }, 100],
      [{ type: "list" }],
      [spawnCat("k", 1)],
      [{ type: "write", id: "k", data: "new\n" }],
      [null, 3_500],
      [{ type: "list" }],
      [{ type: "kill", id: "k" }, 500],
      [sh("q", "trap 'echo bye; exit 0' TERM; echo up; while true; do sleep 0.1; done"), 500],
      [{ type: "kill", id: "q" }, 500],
      [{ type: "list" }],
    ]);
  }, 60_000);

  test("a long store comes back in slices", async () => {
    const out = await same([
      [sh("big", "seq 1 2000"), 800],
      [{ type: "attach", id: "big", fromOffset: 0 }],
      [{ type: "attach", id: "big", fromOffset: 4321 }],
    ], { TOPICS_AI_BRIDGE_REPLAY_SLICE: "1000" });
    expect(out[1]!.got.length).toBeGreaterThan(5);
  }, 60_000);

  test("pooled hosts: shared process, tags, exits, kills, lifetime, idle end", async () => {
    const host = join(root, "pool-host.mjs");
    writeFileSync(host, `
import { createInterface } from "node:readline";
process.stderr.write("host up " + process.argv.slice(2).join(" ") + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const tab = line.indexOf("\\t"), tag = line.slice(0, tab), p = line.slice(tab + 1);
  if (p.startsWith("say ")) process.stdout.write(tag + "\\t" + p.slice(4) + "\\n");
  else if (p.startsWith("exit ")) process.stdout.write(tag + "\\t\\x01exit " + p.slice(5) + "\\n");
  else if (p === "err") process.stderr.write(tag + "\\tmine\\n");
  else if (p === "shout") process.stderr.write("everyone\\n");
  else if (p === "junk") process.stdout.write("untagged\\n" + "t999\\tghost\\n" + tag + "\\tafter\\n");
  else if (p === "die") process.exit(7);
}).on("close", () => process.exit(0));
`);
    const pooled = (id: string, key = "k", more: object = {}) => ({ type: "spawn", id, cliPath: process.execPath, args: [host], cwd: "/tmp", env: {}, pool: { key, max: 2, lifetime: 5, ...more } });
    const say = (id: string, data: string, more: object = {}) => ({ type: "write", id, data, ...more });
    await same([
      [pooled("a"), 700], [pooled("b"), 500], [pooled("c"), 700],
      [{ type: "list" }],
      [say("a", "say one\n\nsay two\n")], [say("b", "say bee\n", { mark: "M" })],
      [say("a", "err\n")], [say("a", "shout\n")], [say("a", "junk\n")],
      [say("a", "exit 4\n")], [say("a", "say gone\n", { rid: 1 })],
      [{ type: "signal", id: "b" }],
      [{ type: "attach", id: "a" }], [{ type: "attach", id: "b", rid: 2 }],
      [{ type: "kill", id: "b" }], [{ type: "list" }],
      [say("c", "die\n"), 800], [{ type: "list" }],
      [pooled("once", "l", { lifetime: 1 }), 700], [say("once", "exit 0\n"), 600],
      [pooled("idle", "i"), 700], [say("idle", "exit nope\n"), 800], [pooled("next", "i"), 700],
      [{ type: "spawn", id: "n", cliPath: "/nonexistent", args: [], pool: { key: "n" } }, 500],
      [{ type: "spawn", id: "m", cliPath: "", pool: { key: "m" } }],
    ], { TOPICS_AI_BRIDGE_POOL_IDLE_MS: "200" });
  }, 90_000);

  test("who may take the socket, and what a shutdown leaves behind", async () => {
    {
      const d = await startDaemon();
      const pidFile = d.sock.replace(/\.sock$/, ".pid");
      expect(readFileSync(pidFile, "utf8")).toBe(String(d.proc.pid));
      // A second daemon leaves a healthy owner alone.
      {
        const late = launch(d.sock, d.store);
        expect(await late.exit).toBe(1);
        expect(late.said()).toContain("Another healthy bridge already on");
      }
      const c = await raw(d.sock);
      const [spawned] = await c.step(spawnCat("live"));
      await stopDaemon(d);
      expect(await d.exit).toBe(0);
      expect(d.said()).toContain("SIGTERM — shutting down, killing 1 session(s).");
      expect([existsSync(d.sock), existsSync(pidFile), existsSync(`${d.sock}.lock`)]).toEqual([false, false, false]);
      await until(() => { try { process.kill(spawned.pid, 0); return false; } catch { return true; } });
      c.close();

      // A mute but listening owner is not evicted; a stale file is taken over.
      const accepted: net.Socket[] = [];
      const mute = net.createServer((s) => accepted.push(s));
      await new Promise<void>((done) => mute.listen(d.sock, () => done()));
      const polite = launch(d.sock, d.store);
      expect(await polite.exit).toBe(1);
      expect(polite.said()).toContain("NOT evicting it");
      for (const s of accepted) s.destroy();
      await new Promise<void>((done) => mute.close(() => done()));
      writeFileSync(d.sock, "");
      writeFileSync(pidFile, "999999");
      const taker = launch(d.sock, d.store);
      await until(() => taker.said().includes("Listening on"));
      expect(readFileSync(pidFile, "utf8")).toBe(String(taker.proc.pid));
      await stopDaemon(taker);
    }
  }, 60_000);

  test("five daemons racing leave one listening", async () => {
    const dir = join(root, "race");
    mkdirSync(dir, { recursive: true });
    const racers = Array.from({ length: 5 }, () => launch(join(dir, "s.sock"), dir));
    await until(() => racers.every((r) => r.said().length > 0), 30_000);
    await until(() => racers.filter((r) => r.proc.exitCode === null).length <= 1, 20_000);
    expect(racers.filter((r) => r.said().includes("Listening on")).length).toBe(1);
    for (const r of racers.filter((r) => r.proc.exitCode === null)) await stopDaemon(r);
  }, 60_000);

  test("an orphan leaves; one with a server that came back stays and adopts it", async () => {
    const env = { TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS: "600", TOPICS_AI_BRIDGE_MONITOR_TICK_MS: "100", TOPICS_AI_BRIDGE_REAL_CLIENT_MS: "300" };
    const corpse = spawn("true");
    await new Promise((done) => corpse.on("exit", done));
    {
      const alone = await startDaemon(env, ["--parent-pid", String(corpse.pid)]);
      expect(await alone.exit).toBe(0);
      expect(alone.said()).toContain("No server reconnected within grace");

      const heir = spawn("sleep", ["30"]);
      const kept = await startDaemon(env, ["--parent-pid", String(corpse.pid)]);
      const c = await raw(kept.sock);
      c.write(`${JSON.stringify({ type: "ping", pid: heir.pid })}\n`);
      await until(() => kept.said().includes("adopting it"), 5_000, "adoption");
      c.close();
      await sleep(1_500);
      expect(kept.proc.exitCode).toBeNull();
      heir.kill("SIGKILL");
      expect(await kept.exit).toBe(0);
    }
  }, 60_000);
});

// ---------------------------------------------------------------- the two clients

async function startClient(d: Daemon) {
  const data = join(d.dir, "data");
  mkdirSync(data, { recursive: true });
  const proc = spawn(RUST_DRIVER, [], {
    env: { ...process.env, TOPICS_AI_BRIDGE_SOCKET: d.sock, TOPICS_DATA_DIR: data, DATA_DIR: data },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(proc);
  proc.stderr!.on("data", () => {});
  const events: any[] = [];
  const waiting = new Map<number, (v: any) => void>();
  createInterface({ input: proc.stdout! }).on("line", (line) => {
    if (!line.startsWith("{")) return;
    const msg = JSON.parse(line);
    if (msg.event) events.push(msg);
    else waiting.get(msg.n)?.(msg);
  });
  let n = 0;
  const call = (op: string, more: object = {}) => new Promise<any>((done) => {
    waiting.set(++n, done);
    proc.stdin!.write(`${JSON.stringify({ n, op, ...more })}\n`);
  });
  const ok = async (op: string, more: object = {}) => {
    const reply = await call(op, more);
    if (reply.error) throw new Error(`${op}: ${reply.error.message}`);
    return reply.ok;
  };
  await ok("new", { socket: d.sock, storeDir: join(data, "ai-bridge"), cmd: RUST_DAEMON, args: [] });
  /** Bytes of a session's frames, checked contiguous from the first one. */
  const bytes = (id: string, from = 0) => {
    let at = from;
    const parts: Buffer[] = [];
    for (const e of events) {
      if (e.event !== "data" || e.id !== id) continue;
      const chunk = Buffer.from(e.chunk, "base64");
      if (e.offset > at) throw new Error(`gap: ${e.offset} after ${at}`);
      if (e.offset + chunk.length <= at) continue;
      parts.push(chunk.subarray(at - e.offset));
      at = e.offset + chunk.length;
    }
    return Buffer.concat(parts).toString();
  };
  return { proc, events, call, ok, bytes, kill: () => proc.kill("SIGKILL"), end: () => proc.stdin!.end() };
}

async function scenario() {
  const d = await startDaemon();
  const c = await startClient(d);
  const log: unknown[] = [];
  const norm = normalizer();
  let seen = 0;
  const note = async (label: string, op: string, more: object = {}) => {
    const reply = await c.call(op, more);
    await sleep(250);
    delete reply.n;
    log.push([label, norm([reply]), norm(c.events.slice(seen)).map((e: unknown) => JSON.stringify(e))]);
    seen = c.events.length;
  };
  const opts = (cliPath: string, args: string[] = []) => ({ cliPath, args, cwd: "/tmp", env: {} });
  await note("connect", "connect");
  await note("register", "register", { id: "t" });
  await note("spawn", "spawn", { id: "t", opts: opts("cat") });
  await note("write", "write", { id: "t", data: "alpha\n" });
  await note("write with mark", "write", { id: "t", data: "beta\n", mark: "row" });
  await note("resumed", "spawn", { id: "t", opts: opts("cat") });
  await note("attach", "attach", { id: "t", from: 0 });
  await note("attach mid", "attachWhole", { id: "t", from: 6 });
  await note("attach live", "attachLive", { id: "t" });
  await note("list", "list");
  await note("has live", "hasLive", { id: "t" });
  await note("detach", "detach", { id: "t" });
  await note("unheard", "write", { id: "t", data: "gone\n" });
  await note("kill", "kill", { id: "t" });
  await note("dead", "hasLive", { id: "t" });
  await note("write to nothing", "write", { id: "t", data: "x" });
  await note("missing", "attach", { id: "t", from: 0 });
  await note("register 2", "register", { id: "s" });
  await note("exit and stderr", "spawn", { id: "s", opts: opts("sh", ["-c", "sleep 0.1; echo e >&2; sleep 0.1; echo o; exit 2"]) });
  await note("after exit", "attach", { id: "s", from: 0 });
  await note("enoent", "spawn", { id: "n", opts: opts("/nonexistent/x") });
  await note("refused", "spawn", { id: "r", opts: opts("") });
  await note("pooled field", "spawn", { id: "p", opts: { ...opts("cat"), pool: { key: "k", max: 2, lifetime: 3 } } });
  await note("signal", "signal", { id: "p", signal: "SIGINT" });
  await note("disposed", "dispose");
  await note("after dispose", "list");
  c.end();
  await stopDaemon(d);
  return log;
}

describe("clients: the Rust one against the Rust daemon", () => {
  test("the transcript Bun's client had with Bun's daemon", async () => {
    const rounds = JSON.parse(JSON.stringify(await scenario())) as unknown[];
    const theirs = bunSaid<unknown[]>("client transcript");
    expect(rounds.length).toBe(theirs.length);
    for (const [i, round] of rounds.entries()) expect(short(round)).toEqual(theirs[i]);
  }, 120_000);

  const LINES = 4000;
  /** Numbered lines, slowly enough that the client dies mid-stream. */
  const counter = `i=1; while [ $i -le ${LINES} ]; do echo "line $i ........................................"; i=$((i+1)); [ $((i % 100)) = 0 ] && sleep 0.05; done; echo done`;
  const whole = `${Array.from({ length: LINES }, (_, i) => `line ${i + 1} ........................................\n`).join("")}done\n`;

  test("resume: the client killed, another takes over", async () => {
    const d = await startDaemon();
    const a = await startClient(d);
    await a.ok("register", { id: "t" });
    await a.ok("spawn", { id: "t", opts: { cliPath: "sh", args: ["-c", counter], cwd: "/tmp", env: {} } });
    await until(() => a.events.length > 3);
    a.kill();
    await sleep(400);
    const before = a.bytes("t");
    expect(before.length).toBeGreaterThan(0);
    expect(before.length).toBeLessThan(whole.length);

    const b = await startClient(d);
    await b.ok("register", { id: "t" });
    const res = await b.ok("attach", { id: "t", from: Buffer.byteLength(before) });
    expect(res.missing).toBeFalsy();
    await until(() => before.length + b.bytes("t", before.length).length >= whole.length, 30_000, "the rest");
    expect(before + b.bytes("t", before.length)).toBe(whole);
    b.end();
    await stopDaemon(d);
  }, 60_000);

  test("a client spawns the daemon, reconnects when it dies and tells the sessions", async () => {
    {
      const dir = join(root, "spawned");
      mkdirSync(dir, { recursive: true });
      const c = await startClient({ dir, sock: join(dir, "s.sock"), store: dir } as Daemon);
      await c.ok("connect");
      await c.ok("list");
      const pidFile = join(dir, "s.pid");
      const first = Number(readFileSync(pidFile, "utf8"));
      expect(await c.ok("daemonPid")).toBe(first);
      expect(readFileSync(join(dir, "data/ai-bridge/daemon.log"), "utf8")).toContain("Listening on");
      process.kill(first, "SIGKILL");
      await until(() => c.events.some((e) => e.event === "reconnect"), 10_000, "reconnect");
      await c.ok("list");
      const second = Number(readFileSync(pidFile, "utf8"));
      expect(second).not.toBe(first);
      await c.ok("dispose");
      c.end();
      process.kill(second, "SIGTERM");
    }
  }, 60_000);
});

// ---------------------------------------------------------------- pure rules

/** A seeded generator, so a failure replays. */
function random(seed: number) {
  return (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
}

function pureDriver() {
  const proc = spawn(RUST_DRIVER, [], { stdio: ["pipe", "pipe", "pipe"] });
  children.add(proc);
  proc.stderr!.on("data", () => {});
  const waiting: Array<(v: any) => void> = [];
  createInterface({ input: proc.stdout! }).on("line", (line) => waiting.shift()?.(JSON.parse(line)));
  return {
    ask: (message: object) => new Promise<any>((done) => { waiting.push((v) => done(v.ok)); proc.stdin!.write(`${JSON.stringify(message)}\n`); }),
    end: () => proc.stdin!.end(),
  };
}

describe("pure rules", () => {
  test("watchdog verdict and daemon launch", async () => {
    const rust = pureDriver();
    const next = random(7);
    for (let i = 0; i < 500; i++) {
      const args = [next(100), next(100), next(100), next(50)] as const;
      expect(await rust.ask({ op: "shouldRecycle", args })).toBe(bunSaid(`shouldRecycle ${args.join(" ")}`));
    }
    for (const moduleDir of ["/a/server/lib", "/$bunfs/root", "/a/b/./c/../lib/"]) for (const found of [true, false]) {
      const bun = bunSaid(`daemonLaunch ${moduleDir} ${found}`);
      expect(await rust.ask({ op: "daemonLaunch", moduleDir, execPath: "/x/bun", exists: found })).toEqual(bun);
    }
    rust.end();
  }, 30_000);

  test("the socket of a data instance", async () => {
    const d = await startDaemon();
    const rust = pureDriver();
    // Fixed folders: the socket is named after them.
    const cwd = "/tmp/topics-parity-cwd";
    for (const dataDir of ["/tmp/topics-parity-inst", "/tmp/topics-parity-ïnst two"]) {
      mkdirSync(dataDir, { recursive: true });
      const bun = bunSaid(`socketPath ${dataDir}`);
      expect(await rust.ask({ op: "socketPath", cwd, dataDir })).toBe(bun);
    }
    rust.end();
    await stopDaemon(d);
  }, 30_000);

  test("broker cursor: random frames, rewinds, abandons and exits", async () => {
    const rust = pureDriver();
    // Each seed is the ops drawn on Bun's cursor and what it held after each (brotli, base64).
    const packed = bunSaid<string>("broker cursor");
    const recorded = JSON.parse(brotliDecompressSync(Buffer.from(packed, "base64")).toString("utf8")) as Array<Array<[object, unknown]>>;
    expect(recorded.length).toBe(600);
    try {
      for (const [at, steps] of recorded.entries()) {
        await rust.ask({ op: "cursor.new" });
        for (const [i, [op, expected]] of steps.entries()) {
          const got = await rust.ask(op);
          if (!Bun.deepEquals(got, expected)) {
            process.stdout.write(`seed ${at + 1}: ${JSON.stringify(steps.slice(0, i + 1).map((s) => s[0]))}\n`);
            expect(got).toEqual(expected);
          }
        }
      }
    } finally {
      rust.end();
    }
  }, 120_000);
});
