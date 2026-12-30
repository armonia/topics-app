/**
 * Memory of the Rust server under a read load, then at rest, and the time of
 * the global board feed. On a synthetic database, never on a live server: it
 * starts its own, with a home and a data folder of its own.
 *
 *   bun bench/server-memory-load.ts build <db-file>
 *   bun bench/server-memory-load.ts run <db-file> <server-binary> [--load 60] [--rest 600]
 *
 * `build` writes the board database of `board-list-latency.ts` and adds chats.
 * Memory is what no file backs: private bytes on Windows, `RssAnon` on Linux,
 * the `footprint` tool on macOS.
 */
import { Database } from "bun:sqlite";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const CHATS = 300;
const MESSAGES_PER_CHAT = 120;
const LONG_CHATS = 8;
const LONG_CHAT_MESSAGES = 3000;

async function build(file: string): Promise<void> {
  execFileSync(process.execPath, [join(ROOT, "bench/board-list-latency.ts"), "build", file], { stdio: "inherit" });
  const db = new Database(file);
  const topic = db.prepare("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
  const message = db.prepare("INSERT INTO messages (id, session_key, role, content, tool_calls, timestamp, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const at = "2026-01-01T00:00:00.000Z";
  const content = "A line of an answer about the board and its cards. ".repeat(30);
  const tools = JSON.stringify([{ id: "t", name: "bash", input: { command: "ls" }, output: "output line\n".repeat(200) }]);
  db.transaction(() => {
    for (let t = 0; t < CHATS; t++) {
      topic.run(`load-${t}`, `Load chat ${t}`, `load-${t}`, `load:${t}`, at, at);
      const count = t < LONG_CHATS ? LONG_CHAT_MESSAGES : MESSAGES_PER_CHAT;
      for (let m = 0; m < count; m++) {
        message.run(`load-${t}-${m}`, `load:${t}`, m % 2 ? "assistant" : "user", content, m % 2 ? tools : null, at, m);
      }
    }
  })();
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}

function memoryMb(pid: number): number {
  if (process.platform === "win32") {
    const out = execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).PrivateMemorySize64`]);
    return Math.round(Number(String(out).trim()) / 1048576);
  }
  if (process.platform === "darwin") {
    const out = String(execFileSync("footprint", ["-f", "bytes", "-p", String(pid)]));
    return Math.round(Number(/phys_footprint:\s+(\d+)/.exec(out)?.[1]) / 1048576);
  }
  return Math.round(Number(/^RssAnon:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]) / 1024);
}

const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * p)] ?? 0;

async function run(source: string, binary: string, loadS: number, restS: number): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "server-memory-"));
  const data = join(scratch, "data");
  const home = join(scratch, "home");
  for (const dir of [data, join(home, ".topics")]) mkdirSync(dir, { recursive: true });
  copyFileSync(source, join(data, "topics.db"));
  const port = 14900 + (process.pid % 90);
  const base = `http://127.0.0.1:${port}`;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC|CLAUDE|TOPICS)/.test(name)));
  const server = spawn(resolve(binary), [], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...inherited, TOPICS_RUST_SOLO: "1", TOPICS_FRONT_ROOT: ROOT, TOPICS_DATA_DIR: data, DATA_DIR: data,
      HOME: home, USERPROFILE: home, TOPICS_HOME: join(home, ".topics"), APP_DATA_DIR: join(home, ".topics"),
      BUN_PORT: String(port), PORT: String(port), SERVER_HOST: "127.0.0.1", NO_TLS: "1", TOPICS_AUTOMATION_GATE: "off",
    },
  });
  let log = "";
  server.stdout.on("data", (chunk) => { log += chunk; });
  server.stderr.on("data", (chunk) => { log += chunk; });
  const bytes: Record<string, number> = {};
  const times: Record<string, number[]> = {};
  async function get(label: string, path: string): Promise<void> {
    const from = performance.now();
    const res = await fetch(base + path);
    const body = await res.arrayBuffer();
    if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${new TextDecoder().decode(body).slice(0, 200)}`);
    (times[label] ??= []).push(performance.now() - from);
    bytes[label] = body.byteLength;
  }
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(`${base}/api/topics`)).ok) break; } catch { /* not listening yet */ }
      if (i > 240 || server.exitCode !== null) throw new Error(`the server did not answer:\n${log.slice(-3000)}`);
      await Bun.sleep(500);
    }
    console.log(`start: ${memoryMb(server.pid!)} MB`);
    const until = Date.now() + loadS * 1000;
    let peak = 0;
    const sampler = setInterval(() => { peak = Math.max(peak, memoryMb(server.pid!)); }, 5000);
    const worker = async (w: number) => {
      for (let i = w; Date.now() < until; i++) {
        await get("all-boards", "/api/all-boards/tasks");
        await get("long chat", `/api/topics/load-${i % LONG_CHATS}/messages`);
        await get("chat", `/api/topics/load-${LONG_CHATS + (i * 7) % (CHATS - LONG_CHATS)}/messages`);
        await get("topics", "/api/topics");
        await get("previews", "/api/topics/previews");
      }
    };
    await Promise.all(Array.from({ length: 8 }, (_, w) => worker(w)));
    clearInterval(sampler);
    console.log(`under load: peak ${peak} MB`);
    for (let passed = 0; passed < restS; passed += 60) {
      await Bun.sleep(Math.min(60, restS - passed) * 1000);
      console.log(`at rest ${Math.min(restS, passed + 60)} s: ${memoryMb(server.pid!)} MB`);
    }
    // The feed alone, one caller: the figure that must not get worse.
    times["all-boards alone"] = [];
    for (let i = 0; i < 50; i++) await get("all-boards alone", "/api/all-boards/tasks");
    for (const [label, values] of Object.entries(times)) {
      console.log(`${label}: n=${values.length} p50=${percentile(values, 0.5).toFixed(1)} ms p95=${percentile(values, 0.95).toFixed(1)} ms bytes=${bytes[label]}`);
    }
    for (const line of log.split("\n").filter((l) => l.startsWith("[memory-probe]")).slice(-1)) console.log(line);
  } finally {
    server.kill();
    await new Promise((done) => { server.once("exit", done); setTimeout(done, 10_000); });
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
}

const [cmd, file, ...rest] = process.argv.slice(2);
const flag = (name: string, otherwise: number) => (rest.includes(name) ? Number(rest[rest.indexOf(name) + 1]) : otherwise);
if (cmd === "build" && file) await build(resolve(file));
else if (cmd === "run" && file && rest[0] && existsSync(file)) await run(resolve(file), rest[0], flag("--load", 60), flag("--rest", 600));
else { console.error("usage: server-memory-load.ts build <db> | run <db> <server-binary> [--load s] [--rest s]"); process.exit(2); }
