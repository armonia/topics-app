#!/usr/bin/env bun
/**
 * Which server the production supervisor starts: Bun (default) or the Rust one
 * without Bun. Off means off: with no marker file, start-prod.sh runs Bun.
 *
 *   bun run server:rust [--now]   build, switch on, wait for the health verdict
 *   bun run server:bun [--now]    back to Bun, after the turns in flight
 *   bun run server:engine         what is selected and what is running
 *
 * A Rust server that fails gives way to the PREVIOUS Rust program that passed the
 * check (server-program.ts). Bun is only the last resort, when there is none.
 *
 * The health check does not live in the command: start-prod.sh runs
 * `check --pid N` beside EVERY Rust server it starts, so a server that does not
 * come up, or stops answering in its first minute, is replaced even with
 * the terminal closed or after a reboot. The same process then stays as the
 * sentinel (server-sentinel.ts) until the server ends, and start-prod.sh tells
 * `exited --code N` how each one ended.
 *
 * Files under TOPICS_HOME (`~/.topics`):
 *   server-engine              "rust" while the Rust server is selected
 *   server-engine-not-ported.log, server-engine-exits   what the sentinel counts
 *   server-engine-verdict.json what the last health check decided
 *   logs/server-engine/        what a server that stopped answering was doing (process-sample.ts)
 *   server-engine-supervisor   pid of the start-prod.sh that reads the marker
 *   server-rs/<key>/           the program of each release (server-program.ts)
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { fetchLocal } from "../cli/topics";
import { topicsHome } from "../server/services/daemon-state";
import { LIVE_DB_NAME, resolveDataDir, resolveStateDir } from "../server/lib/data-dir";
import { integrity } from "./rust-port/db-check";
import { sampleProcess } from "./process-sample";
import { BINARY_NAME, ensure, fallbackFor, forgetFailures, install, isFailed, markFailed, markGood, lastLaunched, treeKey, type Version } from "./server-program";
import { forgetSignals, limits, notPortedRoutes, readPs, sentinel, unaskedExit, type Signal } from "./server-sentinel";

const ROOT = join(import.meta.dir, "..");

/** Routes the app cannot live without: all must answer 200 to the local owner. */
export const PROBE_PATHS = ["/", "/api/system/status", "/api/system/presence", "/api/topics", "/api/projects"];

const enginePath = () => join(topicsHome(), "server-engine");
const verdictPath = () => join(topicsHome(), "server-engine-verdict.json");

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
  if (engine === "rust") {
    forgetSignals(topicsHome());
    writeFileSync(enginePath(), "rust\n");
  } else rmSync(enginePath(), { force: true });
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
    signal: AbortSignal.timeout(seconds("TOPICS_ENGINE_CALL_S", 10)),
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

/** Saves what a silent server is doing. Whatever goes wrong here, it is still stopped. */
function keepEvidence(pid: number): void {
  if (!alive(pid)) return;
  try {
    const path = sampleProcess(pid, join(topicsHome(), "logs", "server-engine"), 3);
    if (path) console.log(`[server-engine] what the server was doing before it was stopped: ${path}`);
  } catch (error) {
    console.error(`[server-engine] no sample of the server: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function writeVerdict(verdict: Verdict): void {
  writeFileSync(`${verdictPath()}.tmp`, JSON.stringify(verdict));
  renameSync(`${verdictPath()}.tmp`, verdictPath());
}

/**
 * `failed` gives way to the previous Rust program; with none (or no program to blame) Bun
 * is selected. The supervisor's next launch picks what runs.
 */
function revert(failed: Version | null, pid: number, reason: string): void {
  if (failed) markFailed(failed, reason);
  const back = failed && fallbackFor(failed);
  // Selecting Rust again also starts its counts over: they were the failed program's.
  selectEngine(back ? "rust" : "bun");
  writeVerdict({ pid, ok: false, reason, at: new Date().toISOString() });
  const to = back ? `the previous Rust program (${back.key.slice(0, 10)})` : "Bun";
  console.log(`[server-engine] the Rust server failed (${reason}): back to ${to}`);
}

/**
 * Asks a server to stop once nothing is in flight and waits for it to end.
 * "silent": it stopped answering meanwhile, so it cannot be waited for.
 */
async function drain(pid: number, state: DaemonState, waitMs: number): Promise<"ended" | "refused" | "silent" | "waiting"> {
  const asked = await call(state, "/__daemon/restart-when-idle?zeroTurns=1", "POST").catch(() => null);
  if (asked?.status !== 202) return "refused";
  const end = Date.now() + waitMs;
  for (let strikes = 0, probeAt = 0; alive(pid); await sleep(200)) {
    if (Date.now() >= end) return "waiting";
    if (Date.now() < probeAt) continue;
    probeAt = Date.now() + limits().everyMs;
    const health = await call(state, "/__daemon/healthz").catch(() => null);
    strikes = health?.status === 200 || !alive(pid) ? 0 : strikes + 1;
    if (strikes >= 3) return "silent";
  }
  return "ended";
}

/** The sentinel's way back: the switch first, then the server goes. */
async function fallBack(pid: number, signal: Signal, program: Version | null): Promise<void> {
  const copy = signal.reason.startsWith("integrity_check") ? ` (the database copy taken before Rust is ${backupPath()}, restore it by hand)` : "";
  const grace = program && fallbackFor(program) ? 5 : 30;
  revert(program, pid, signal.reason + copy);
  const state = readState();
  if (signal.drain && state?.pid === pid) await drain(pid, state, seconds("TOPICS_SENTINEL_DRAIN_S", 1800));
  if (signal.reason.startsWith("healthz failed")) keepEvidence(pid);
  await stop(pid, seconds("TOPICS_SENTINEL_STOP_S", grace));
}

const databasePath = () => join(resolveDataDir(resolveStateDir(ROOT)), LIVE_DB_NAME);

/** `PRAGMA integrity_check`, in a process of its own. A database that cannot be read right now says nothing. */
function integrityFindings(path: string): string[] {
  try {
    const db = new Database(path, { readonly: true });
    try {
      return integrity(db);
    } finally {
      db.close();
    }
  } catch (error) {
    const code = (error as { code?: string }).code ?? "";
    return /^SQLITE_(CORRUPT|NOTADB)/.test(code) ? [code] : [];
  }
}

async function integrityInChild(): Promise<string[]> {
  const child = Bun.spawn([process.execPath, import.meta.path, "integrity", databasePath()], { stdout: "pipe", stderr: "inherit" });
  const out = await new Response(child.stdout).text();
  try {
    return JSON.parse(out) as string[];
  } catch {
    return [];
  }
}

/**
 * Runs until the server ends, Bun is selected, or a threshold brings Bun back.
 * Only for a server the boot check found healthy: it has had its boot window.
 */
async function watchHealthy(pid: number, program: Version | null): Promise<void> {
  const l = limits();
  const since = () => statSync(enginePath(), { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
  const signal = await sentinel(
    pid,
    {
      alive: () => alive(pid),
      selected: selectedEngine,
      state: readState,
      unhealthy: async (state) => {
        try {
          const res = await call(state, "/__daemon/healthz?query=1");
          await res.arrayBuffer();
          return res.status === 200 ? null : `it answered ${res.status}`;
        } catch (error) {
          return `no answer: ${error instanceof Error ? error.message : String(error)}`;
        }
      },
      usage: () => readPs(spawnSync("ps", ["-o", "rss=,time=", "-p", String(pid)], { encoding: "utf8" }).stdout),
      notPorted: () => notPortedRoutes(topicsHome(), since(), l.routesMs),
      integrity: integrityInChild,
      sleep,
      now: Date.now,
    },
    l,
    true,
  );
  if (signal) await fallBack(pid, signal, program);
}

async function check(pid: number): Promise<void> {
  // Read now: after a failure the supervisor launches, and records, another one.
  const program = lastLaunched();
  // With a program to go back to, a broken one must be gone within a minute of its launch:
  // this window, the stop and the next boot. Without one, a slow boot is waited for.
  const quick = program !== null && fallbackFor(program) !== null;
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
      bootMs: seconds("TOPICS_ENGINE_BOOT_S", quick ? 35 : 120),
      stableMs: seconds("TOPICS_ENGINE_STABLE_S", 60),
      everyMs: seconds("TOPICS_ENGINE_EVERY_S", 2),
      strikes: 3,
    },
  );
  if (!verdict) return;
  if (verdict.ok) {
    if (program) markGood(program);
    writeVerdict({ pid, ...verdict, at: new Date().toISOString() });
    return watchHealthy(pid, program);
  }
  revert(program, pid, verdict.reason);
  keepEvidence(pid);
  await stop(pid, quick ? 5_000 : 30_000);
}

const backupPath = () => join(topicsHome(), "backups", "before-rust.db");

/**
 * The database as it was before Rust, copied by the supervisor while no server
 * holds it. One per switch: a later Rust restart must not replace it.
 */
export function backupDatabase(): string | null {
  const target = backupPath();
  if (existsSync(target)) return target;
  const source = databasePath();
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

/** The program of the code the supervisor runs: the release in service, or this checkout. */
function installProgram(): void {
  const release = spawnSync("bash", [join(ROOT, "scripts/release-run-dir.sh")], { encoding: "utf8" }).stdout.trim();
  const tree = release || ROOT;
  const given = process.env.TOPICS_RUST_FRONT_BIN;
  if (given) install(given, treeKey(tree));
  else if (release) ensure(release, "HEAD");
  else {
    console.log("building the Rust server (cargo build --release)...");
    const commit = spawnSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const env = { ...process.env, TOPICS_PROGRAM_KEY: treeKey(ROOT), TOPICS_PROGRAM_COMMIT: commit };
    const cargo = spawnSync("cargo", ["build", "--release", "--manifest-path", join(ROOT, "server-rs/Cargo.toml")], { stdio: "inherit", env });
    if (cargo.status !== 0) throw new Error("the build failed: nothing was switched");
    install(join(ROOT, "server-rs/target/release", BINARY_NAME), treeKey(ROOT));
  }
  // The one fixed program of before: a supervisor that still reads it would run old code.
  rmSync(join(topicsHome(), "server-rs", BINARY_NAME), { force: true });
}

async function switchToRust(now: boolean): Promise<void> {
  if (!supervisorPid()) {
    throw new Error("no running start-prod.sh reads the switch: restart the supervisor once from a checkout that has it");
  }
  const old = readState();
  const problem = old ? await healthProblem(old) : "no daemon-state.json";
  if (!old || problem) throw new Error(`the running server is not healthy (${problem}): fix that before switching`);
  const onRust = selectedEngine() === "rust" && isRust(old.pid);
  // A switch asked by hand tries a program that failed before once more.
  if (!forgetFailures() && onRust) return console.log(`already on Rust (pid ${old.pid})`);
  installProgram();
  rmSync(verdictPath(), { force: true });
  // The copy of the last switch is kept aside: this one takes its own.
  if (existsSync(backupPath())) renameSync(backupPath(), `${backupPath()}.previous`);
  selectEngine("rust");
  // Bun waits for the turns in flight; `--now` cuts them.
  // `zeroTurns`: Rust is not proven to take over a turn Bun would leave running.
  const asked = await call(old, now ? "/__daemon/shutdown" : "/__daemon/restart-when-idle?zeroTurns=1", "POST");
  if (asked.status !== 202) {
    if (!onRust) selectEngine("bun");
    throw new Error(`the running server refused the restart (${asked.status}): nothing was switched`);
  }
  console.log(now ? "restarting..." : "waiting for the turns in flight to finish, then restarting...");
  const end = Date.now() + seconds("TOPICS_ENGINE_WAIT_S", 2000);
  while (Date.now() < end) {
    const verdict = readJson<Verdict>(verdictPath());
    if (verdict?.ok) return console.log(`on Rust (pid ${verdict.pid}). Back with: bun run server:bun`);
    if (verdict) {
      const back = selectedEngine() === "rust" ? "the previous Rust program takes over" : "Bun is selected again";
      throw new Error(`the health check failed, ${back}: ${verdict.reason}`);
    }
    await sleep(1000);
  }
  selectEngine("bun");
  throw new Error("no verdict in time: Bun is selected again, check the supervisor log");
}

async function switchToBun(now: boolean): Promise<void> {
  const state = readState();
  selectEngine("bun");
  if (state && alive(state.pid) && isRust(state.pid)) {
    // It waits for its turns, unless `--now` cuts them or it cannot be asked.
    let how: Awaited<ReturnType<typeof drain>> = "refused";
    if (!now) {
      console.log("waiting for the turns in flight to finish (--now cuts them)...");
      how = await drain(state.pid, state, seconds("TOPICS_ENGINE_WAIT_S", 2000));
    }
    if (how === "waiting") {
      throw new Error("turns are still in flight: Bun is selected and starts when they end; bun run server:bun --now cuts them");
    }
    if (how !== "ended") {
      const asked = await call(state, "/__daemon/shutdown", "POST").catch(() => null);
      for (const end = Date.now() + 30_000; asked?.status === 202 && alive(state.pid) && Date.now() < end; ) await sleep(200);
      await stop(state.pid, 5_000);
    }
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
  const program = lastLaunched();
  const back = program && fallbackFor(program);
  console.log(`go back to: ${back ? `Rust program ${back.key.slice(0, 10)} on ${back.root}` : "Bun (no previous Rust program)"}`);
  const verdict = readJson<Verdict>(verdictPath());
  if (verdict) console.log(`last check: ${verdict.ok ? "passed" : "FAILED"} at ${verdict.at} (${verdict.reason})`);
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command === "rust") return switchToRust(rest.includes("--now"));
  if (command === "bun") return switchToBun(rest.includes("--now"));
  if (command === "status") return status();
  if (command === "check" && rest[0] === "--pid") return check(Number(rest[1]));
  if (command === "exited" && rest[0] === "--code") {
    if (selectedEngine() !== "rust") return;
    const program = lastLaunched();
    // The check already replaced it: this end is its own doing, not the next program's.
    if (program && isFailed(program)) return;
    const reason = unaskedExit(topicsHome(), Number(rest[1]), Date.now(), limits());
    return reason ? revert(program, 0, reason) : undefined;
  }
  if (command === "integrity" && rest[0]) return console.log(JSON.stringify(integrityFindings(rest[0])));
  // From the supervisor, when no program at all can be launched: only Bun is left.
  if (command === "revert") return revert(null, 0, rest.join(" ") || "asked");
  if (command === "backup") return console.log(`[server-engine] database copy: ${backupDatabase() ?? "no database yet"}`);
  throw new Error("usage: server-engine.ts rust [--now] | bun [--now] | status");
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
