#!/usr/bin/env bun
/**
 * Which server the production supervisor starts: Bun (default) or the Rust one
 * without Bun. Off means off: with no marker file, start-prod.sh runs Bun.
 *
 *   bun run server:rust [--now]   build, switch on, wait for the health verdict
 *   bun run server:bun            back to Bun
 *   bun run server:engine         what is selected and what is running
 *
 * The health check does not live in the command: start-prod.sh runs
 * `check --pid N` beside EVERY Rust server it starts, so a server that does not
 * come up, or stops answering in its first minute, goes back to Bun even with
 * the terminal closed or after a reboot.
 *
 * Files under TOPICS_HOME (`~/.topics`):
 *   server-engine              "rust" while the Rust server is selected
 *   server-engine-verdict.json what the last health check decided
 *   server-engine-supervisor   pid of the start-prod.sh that reads the marker
 *   server-rs/topics-server-rs the binary that runs
 */
import { copyFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { fetchLocal } from "../cli/topics";
import { LIVE_DB_NAME, resolveDataDir, resolveStateDir } from "../server/lib/data-dir";

const ROOT = join(import.meta.dir, "..");
const BINARY_NAME = "topics-server-rs";

/** Routes the app cannot live without: all must answer 200 to the local owner. */
export const PROBE_PATHS = ["/", "/api/system/status", "/api/system/presence", "/api/topics", "/api/projects"];

export const topicsHome = (): string => process.env.TOPICS_HOME || join(homedir(), ".topics");
const enginePath = () => join(topicsHome(), "server-engine");
const verdictPath = () => join(topicsHome(), "server-engine-verdict.json");
export const binaryPath = () => join(topicsHome(), "server-rs", BINARY_NAME);

export interface Verdict { pid: number; ok: boolean; reason: string; at: string }
export interface DaemonState { pid: number; port: number; token: string }

export function selectedEngine(): "rust" | "bun" {
  try {
    return readFileSync(enginePath(), "utf8").trim() === "rust" ? "rust" : "bun";
  } catch {
    return "bun";
  }
}

export function selectEngine(engine: "rust" | "bun"): void {
  mkdirSync(topicsHome(), { recursive: true });
  if (engine === "rust") writeFileSync(enginePath(), "rust\n");
  else rmSync(enginePath(), { force: true });
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

const readState = () => readJson<DaemonState>(join(topicsHome(), "daemon-state.json"));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const isRust = (pid: number): boolean =>
  spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.includes(BINARY_NAME);

function supervisorPid(): number | null {
  try {
    const pid = Number(readFileSync(join(topicsHome(), "server-engine-supervisor"), "utf8").trim());
    return pid > 0 && alive(pid) ? pid : null;
  } catch {
    return null;
  }
}

function call(state: DaemonState, path: string, method: "GET" | "POST" = "GET"): Promise<Response> {
  return fetchLocal(state.port, path, {
    method,
    headers: { authorization: `Bearer ${state.token}` },
    signal: AbortSignal.timeout(10_000),
  });
}

/** `null` when the server at `state` is healthy, otherwise what is wrong. */
export async function healthProblem(state: DaemonState, request: typeof call = call): Promise<string | null> {
  try {
    const health = await request(state, "/__daemon/healthz?query=1");
    if (health.status !== 200) return `healthz answered ${health.status}`;
    const body = (await health.json()) as { db?: string; bundle?: { ok?: boolean; missing?: string | null } };
    if (body.db !== "ok") return `database: ${body.db ?? "not read"}`;
    if (body.bundle?.ok !== true) return `app bundle: ${body.bundle?.missing ?? "not ok"}`;
    for (const path of PROBE_PATHS) {
      const res = await request(state, path);
      await res.arrayBuffer();
      if (res.status !== 200) return `GET ${path} answered ${res.status}`;
    }
    return null;
  } catch (error) {
    return `no answer: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export interface CheckDeps {
  state(): DaemonState | null;
  alive(): boolean;
  selected(): "rust" | "bun";
  /** False once the supervisor is stopping: a server that ends then has not failed. */
  supervised(): boolean;
  problem(state: DaemonState): Promise<string | null>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface CheckTiming { bootMs: number; stableMs: number; everyMs: number; strikes: number }

/**
 * Watches one Rust server from its launch: it must be healthy within `bootMs`
 * and stay so for `stableMs`. `null`: nothing to judge (switched off meanwhile,
 * or the supervisor is stopping).
 */
export async function judge(pid: number, deps: CheckDeps, t: CheckTiming): Promise<{ ok: boolean; reason: string } | null> {
  const start = deps.now();
  let healthySince: number | null = null;
  let strikes = 0;
  let last = "it never wrote its state file";
  for (;;) {
    if (deps.selected() !== "rust") return null;
    if (!deps.alive()) {
      await deps.sleep(t.everyMs);
      return deps.supervised() && deps.selected() === "rust" ? { ok: false, reason: `the server ended (${last})` } : null;
    }
    const state = deps.state();
    if (state?.pid === pid) {
      const problem = await deps.problem(state);
      if (problem === null) {
        strikes = 0;
        healthySince ??= deps.now();
        if (deps.now() - healthySince >= t.stableMs) return { ok: true, reason: "healthy" };
      } else {
        last = problem;
        if (healthySince !== null && ++strikes >= t.strikes) return { ok: false, reason: `stopped answering: ${problem}` };
      }
    }
    if (healthySince === null && deps.now() - start >= t.bootMs) return { ok: false, reason: `not healthy in ${t.bootMs / 1000}s: ${last}` };
    await deps.sleep(t.everyMs);
  }
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const seconds = (name: string, fallback: number) => Number(process.env[name] || fallback) * 1000;

async function stop(pid: number, waitMs = 30_000): Promise<void> {
  if (!alive(pid)) return;
  process.kill(pid, "SIGTERM");
  for (const end = Date.now() + waitMs; alive(pid) && Date.now() < end; ) await sleep(200);
  if (alive(pid)) process.kill(pid, "SIGKILL");
}

function writeVerdict(verdict: Verdict): void {
  writeFileSync(`${verdictPath()}.tmp`, JSON.stringify(verdict));
  renameSync(`${verdictPath()}.tmp`, verdictPath());
}

/** Selects Bun again and says why. */
function revert(pid: number, reason: string): void {
  selectEngine("bun");
  writeVerdict({ pid, ok: false, reason, at: new Date().toISOString() });
  console.log(`[server-engine] the Rust server failed its health check (${reason}): back to Bun`);
}

async function check(pid: number): Promise<void> {
  const verdict = await judge(
    pid,
    {
      state: readState,
      alive: () => alive(pid),
      selected: selectedEngine,
      supervised: () => existsSync(process.env.TOPICS_SUPERVISOR_LOCK || "/tmp/topics-start-prod.lock"),
      problem: (state) => healthProblem(state),
      sleep,
      now: Date.now,
    },
    {
      bootMs: seconds("TOPICS_ENGINE_BOOT_S", 120),
      stableMs: seconds("TOPICS_ENGINE_STABLE_S", 60),
      everyMs: seconds("TOPICS_ENGINE_EVERY_S", 2),
      strikes: 3,
    },
  );
  if (!verdict) return;
  if (verdict.ok) return writeVerdict({ pid, ...verdict, at: new Date().toISOString() });
  revert(pid, verdict.reason);
  await stop(pid);
}

const backupPath = () => join(topicsHome(), "backups", "before-rust.db");

/**
 * The database as it was before Rust, copied by the supervisor while no server
 * holds it. One per switch: a later Rust restart must not replace it.
 */
export function backupDatabase(): string | null {
  const target = backupPath();
  if (existsSync(target)) return target;
  const source = join(resolveDataDir(resolveStateDir(ROOT)), LIVE_DB_NAME);
  if (!existsSync(source)) return null;
  mkdirSync(join(topicsHome(), "backups"), { recursive: true });
  const db = new Database(source);
  try {
    db.run("VACUUM INTO ?", [target]);
  } finally {
    db.close();
  }
  return target;
}

function installBinary(): void {
  let built = process.env.TOPICS_RUST_FRONT_BIN;
  if (!built) {
    console.log("building the Rust server (cargo build --release)...");
    const cargo = spawnSync("cargo", ["build", "--release", "--manifest-path", join(ROOT, "server-rs/Cargo.toml")], { stdio: "inherit" });
    if (cargo.status !== 0) throw new Error("the build failed: nothing was switched");
    built = join(ROOT, "server-rs/target/release", BINARY_NAME);
  }
  if (!existsSync(built)) throw new Error(`no binary at ${built}`);
  mkdirSync(join(topicsHome(), "server-rs"), { recursive: true });
  copyFileSync(built, `${binaryPath()}.tmp`);
  chmodSync(`${binaryPath()}.tmp`, 0o755);
  renameSync(`${binaryPath()}.tmp`, binaryPath());
}

async function switchToRust(now: boolean): Promise<void> {
  if (!supervisorPid()) {
    throw new Error("no running start-prod.sh reads the switch: restart the supervisor once from a checkout that has it");
  }
  const old = readState();
  const problem = old ? await healthProblem(old) : "no daemon-state.json";
  if (!old || problem) throw new Error(`the running server is not healthy (${problem}): fix that before switching`);
  if (selectedEngine() === "rust" && isRust(old.pid)) return console.log(`already on Rust (pid ${old.pid})`);
  installBinary();
  rmSync(verdictPath(), { force: true });
  // The copy of the last switch is kept aside: this one takes its own.
  if (existsSync(backupPath())) renameSync(backupPath(), `${backupPath()}.previous`);
  selectEngine("rust");
  // Bun waits for the turns in flight; `--now` cuts them.
  const asked = await call(old, now ? "/__daemon/shutdown" : "/__daemon/restart-when-idle", "POST");
  if (asked.status !== 202) {
    selectEngine("bun");
    throw new Error(`the running server refused the restart (${asked.status}): nothing was switched`);
  }
  console.log(now ? "restarting..." : "waiting for the turns in flight to finish, then restarting...");
  const end = Date.now() + seconds("TOPICS_ENGINE_WAIT_S", 2000);
  while (Date.now() < end) {
    const verdict = readJson<Verdict>(verdictPath());
    if (verdict?.ok) return console.log(`on Rust (pid ${verdict.pid}). Back with: bun run server:bun`);
    if (verdict) throw new Error(`the health check failed, Bun is selected again: ${verdict.reason}`);
    await sleep(1000);
  }
  selectEngine("bun");
  throw new Error("no verdict in time: Bun is selected again, check the supervisor log");
}

async function switchToBun(): Promise<void> {
  const state = readState();
  selectEngine("bun");
  if (state && alive(state.pid) && isRust(state.pid)) {
    // The Rust server cannot wait for quiet turns: it stops now.
    const asked = await call(state, "/__daemon/shutdown", "POST").catch(() => null);
    for (const end = Date.now() + 30_000; asked?.status === 202 && alive(state.pid) && Date.now() < end; ) await sleep(200);
    await stop(state.pid, 5_000);
  }
  const end = Date.now() + seconds("TOPICS_ENGINE_BOOT_S", 180);
  let problem: string | null = "not started";
  while (Date.now() < end) {
    const next = readState();
    if (next && alive(next.pid) && !isRust(next.pid)) {
      problem = await healthProblem(next);
      if (!problem) return console.log(`on Bun (pid ${next.pid})`);
    }
    await sleep(1000);
  }
  throw new Error(`Bun is selected but does not answer yet (${problem}): check the supervisor log`);
}

async function status(): Promise<void> {
  const state = readState();
  const running = state && alive(state.pid) ? `${isRust(state.pid) ? "rust" : "bun"} (pid ${state.pid}, port ${state.port})` : "nothing";
  console.log(`selected: ${selectedEngine()}\nrunning:  ${running}`);
  if (running !== "nothing") console.log(`health:   ${(await healthProblem(state!)) ?? "ok"}`);
  const verdict = readJson<Verdict>(verdictPath());
  if (verdict) console.log(`last check: ${verdict.ok ? "passed" : "FAILED"} at ${verdict.at} (${verdict.reason})`);
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command === "rust") return switchToRust(rest.includes("--now"));
  if (command === "bun") return switchToBun();
  if (command === "status") return status();
  if (command === "check" && rest[0] === "--pid") return check(Number(rest[1]));
  if (command === "revert") return revert(0, rest.join(" ") || "asked");
  if (command === "backup") return console.log(`[server-engine] database copy: ${backupDatabase() ?? "no database yet"}`);
  throw new Error("usage: server-engine.ts rust [--now] | bun | status");
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
