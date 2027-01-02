#!/usr/bin/env bun
/**
 * The server the production supervisor runs, and what happens when it fails.
 * There is one engine, the Rust server; the way back is the program of the
 * previous version (server-way-back.ts).
 *
 *   bun run server:engine           what is running and what was given up on
 *   bun run server:previous [--now] leave the running program for the previous one
 *   bun run server:retry            try again what was given up on, at the next start
 *
 * start-prod.sh asks `program <tree>` before every launch, runs `check` beside
 * EVERY server it starts, so a program that does not come up or stops answering
 * is left even with the terminal closed or after a reboot, and tells `exited`
 * how each one ended. `check` then stays as the sentinel (server-sentinel.ts)
 * until the server ends.
 *
 * Files under TOPICS_HOME (`~/.topics`), beside those of server-way-back.ts:
 *   server-engine-running      key of the program last started
 *   server-engine-not-ported.log, server-engine-exits   what the sentinel counts
 *   server-engine-verdict.json what the last health check decided
 *   server-engine-unsaid       news for the bell and the phones, until a server takes it
 *   logs/server-engine/        what a server that stopped answering was doing (process-sample.ts)
 *   server-engine-supervisor   pid of the running start-prod.sh
 *   server-rs/<key>/           the program of each release (server-program.ts)
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { fetchLocal } from "../cli/topics";
import { topicsHome } from "./lib/state/daemon-state";
import { LIVE_DB_NAME, resolveDataDir, resolveStateDir } from "./lib/state/data-dir";
import { integrity } from "./rust-port/db-check";
import { sampleProcess } from "./process-sample";
import { BINARY_NAME, ensure, install, isHere, runPath, treeKey } from "./server-program";
import { forgetSignals, limits, notPortedRoutes, readPs, sentinel, unaskedExit, type Signal } from "./server-sentinel";
import {
  choose, fail, forgetFailures, hasWayBack, healthyKeys, healthyRoot, markHealthy, onHold, rejectedKeys,
  type Candidates, type Outcome,
} from "./server-way-back";

const ROOT = join(import.meta.dir, "..");

/** Routes the app cannot live without: all must answer 200 to the local owner. */
export const PROBE_PATHS = ["/", "/api/system/status", "/api/system/presence", "/api/topics", "/api/projects"];

const runningPath = () => join(topicsHome(), "server-engine-running");
const verdictPath = () => join(topicsHome(), "server-engine-verdict.json");

export interface Verdict { pid: number; ok: boolean; reason: string; at: string }
export interface DaemonState { pid: number; port: number; token: string }

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim() || null;
  } catch {
    return null;
  }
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

function supervisorPid(): number | null {
  const pid = Number(readText(join(topicsHome(), "server-engine-supervisor")));
  return pid > 0 && alive(pid) ? pid : null;
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const seconds = (name: string, fallback: number) => Number(process.env[name] || fallback) * 1000;

function call(state: DaemonState, path: string, method: "GET" | "POST" = "GET", timeoutMs = seconds("TOPICS_ENGINE_CALL_S", 10)): Promise<Response> {
  return fetchLocal(state.port, path, {
    method,
    headers: { authorization: `Bearer ${state.token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Shorter than the other calls: a hung program has to be left within a minute. */
const probe = (state: DaemonState, path: string) => call(state, path, "GET", seconds("TOPICS_SENTINEL_CALL_S", 5));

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
  problem(state: DaemonState): Promise<string | null>;
  /** The database was written just now: a long start is the copy or a migration. */
  busy(): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface CheckTiming { bootMs: number; prepareMs: number; stableMs: number; everyMs: number; strikes: number }

/**
 * Watches one server from its launch: it must be healthy within `bootMs` (up to
 * `prepareMs` while it writes the database) and stay so for `stableMs`. `null`:
 * nothing to judge (it ended, which `exited` judges).
 */
export async function judge(pid: number, deps: CheckDeps, t: CheckTiming): Promise<{ ok: boolean; reason: string } | null> {
  const start = deps.now();
  let healthySince: number | null = null;
  let strikes = 0;
  let last = "it never wrote its state file";
  for (;;) {
    if (!deps.alive()) return null;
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
    const waited = deps.now() - start;
    if (healthySince === null && waited >= t.bootMs && !(deps.busy() && waited < t.prepareMs)) {
      return { ok: false, reason: `not healthy in ${Math.round(waited / 1000)}s: ${last}` };
    }
    await deps.sleep(t.everyMs);
  }
}

async function stop(pid: number, waitMs = seconds("TOPICS_SENTINEL_STOP_S", 5)): Promise<void> {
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

const unsaidPath = () => join(topicsHome(), "server-engine-unsaid");

/**
 * In the supervisor log, on a Mac in a notification, and queued for the bell of
 * the app and the phones: `deliver` sends it through the next server that answers,
 * since the one it speaks of may be the one that does not.
 */
function say(message: string): void {
  console.error(`[server-engine] ${message}`);
  mkdirSync(topicsHome(), { recursive: true });
  appendFileSync(unsaidPath(), `${JSON.stringify({ at: Date.now(), message })}\n`);
  if (process.env.TOPICS_ALARM_BANNER === "0" || process.platform !== "darwin") return;
  spawnSync("osascript", ["-e", `display notification ${JSON.stringify(message.slice(0, 200))} with title "Topics server"`], { stdio: "ignore" });
}

/** Posts what is queued to the server at `state`; what it does not take stays queued. */
async function deliver(state: DaemonState | null): Promise<void> {
  if (!state) return;
  // Taken by rename: a line queued meanwhile goes to a new file and is not lost.
  const taken = `${unsaidPath()}.${process.pid}`;
  try {
    renameSync(unsaidPath(), taken);
  } catch {
    return;
  }
  // Each piece of news once: a long loop of failures is not a row of phone alerts.
  const queued = new Map<string, number>();
  for (const line of readFileSync(taken, "utf8").split("\n").filter(Boolean)) {
    const { at, message } = JSON.parse(line) as { at: number; message: string };
    queued.set(message, at);
  }
  for (const [message, at] of queued) {
    const notice = { kind: "system", title: "Topics server", body: message, dedupeKey: `server-engine-${at}`, push: true };
    const res = await fetchLocal(state.port, "/api/notifications", {
      method: "POST",
      headers: { authorization: `Bearer ${state.token}`, "content-type": "application/json" },
      body: JSON.stringify(notice),
      signal: AbortSignal.timeout(seconds("TOPICS_ENGINE_CALL_S", 10)),
    }).catch(() => null);
    if (!res?.ok) appendFileSync(unsaidPath(), `${JSON.stringify({ at, message })}\n`);
  }
  rmSync(taken, { force: true });
}

/** The release before the one in service: a way back before any boot check. */
function previousRelease(): { key: string; root: string } | null {
  try {
    const root = realpathSync(join(releasesDir(), "previous"));
    return { key: treeKey(root), root };
  } catch {
    return null;
  }
}

/** Where the program of `key` starts: on the code it was built from, when that folder is still there. */
function rootOf(key: string, tree: string): string {
  if (key === keyOfTree(tree)) return tree;
  const kept = healthyRoot(topicsHome(), key);
  if (kept && existsSync(kept)) return kept;
  const previous = previousRelease();
  return previous?.key === key ? previous.root : tree;
}

function keyOfTree(tree: string): string | null {
  try {
    return treeKey(tree);
  } catch {
    return null;
  }
}

const candidates = (tree: string | null): Candidates => ({ tree, previousRelease: previousRelease()?.key ?? null, available: isHere });
/** The same, with the key of the code the supervisor is running now. */
const running = (): Candidates => candidates(keyOfTree(process.env.TOPICS_RUN_DIR || ROOT));

const SAID: Record<Outcome, string> = {
  previous: "the program of the previous version runs next",
  again: "there is no previous program: the same one starts again",
  hold: "there is no previous program and it failed too often: the supervisor waits before trying again",
};

const releasesDir = () => process.env.TOPICS_RELEASES_DIR || join(homedir(), ".topics", "releases");

function realPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * In release mode the previous program starts on the folder of its own release:
 * `current` goes back there with it, or every round that compares the two asks
 * for a restart again. The version left behind is not switched on again, because
 * release.sh refuses a program that was given up on.
 */
function releaseGoesBack(key: string): void {
  const tree = process.env.TOPICS_RUN_DIR || ROOT;
  const current = join(releasesDir(), "current");
  const on = realPath(current);
  if (!on || on !== realPath(tree) || key !== keyOfTree(tree)) return;
  const next = choose(topicsHome(), running());
  const back = next ? realPath(rootOf(next, tree)) : null;
  if (!back || back === on || !existsSync(join(back, ".release-ok")) || dirname(back) !== realPath(releasesDir())) return;
  const link = join(releasesDir(), ".current.tmp");
  rmSync(link, { force: true });
  symlinkSync(back, link);
  renameSync(link, current);
  say(`the release goes back with it, to ${basename(back).slice(0, 10)}`);
}

/** Gives up on `key`, or counts the failure when there is nothing to go to. */
function failure(pid: number, key: string, reason: string): Outcome {
  const outcome = fail(topicsHome(), key, reason, running(), Date.now());
  writeVerdict({ pid, ok: false, reason, at: new Date().toISOString() });
  say(`the server program ${key.slice(0, 10)} failed (${reason}): ${SAID[outcome]}`);
  if (outcome === "previous") releaseGoesBack(key);
  return outcome;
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
    const health = await probe(state, "/__daemon/healthz").catch(() => null);
    strikes = health?.status === 200 || !alive(pid) ? 0 : strikes + 1;
    if (strikes >= 3) return "silent";
  }
  return "ended";
}

const databasePath = () => join(resolveDataDir(resolveStateDir(ROOT)), LIVE_DB_NAME);

/** Written in the last ten seconds, the database or its journal. */
function databaseBusy(): boolean {
  const path = databasePath();
  return [path, `${path}-wal`].some((file) => Date.now() - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 10_000);
}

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

/** Runs until the server ends or a threshold gives up on it. */
async function watchHealthy(pid: number, key: string): Promise<void> {
  const l = limits();
  const since = () => statSync(runningPath(), { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
  const told = new Set<string>();
  for (;;) {
    const signal = await sentinel(
      pid,
      {
        alive: () => alive(pid),
        state: readState,
        unhealthy: async (state) => {
          try {
            const res = await probe(state, "/__daemon/healthz?query=1");
            await res.arrayBuffer();
            if (res.status === 200) await deliver(state);
            return res.status === 200 ? null : `it answered ${res.status}`;
          } catch (error) {
            return `no answer: ${error instanceof Error ? error.message : String(error)}`;
          }
        },
        usage: () => readPs(spawnSync("ps", ["-o", "rss=,time=", "-p", String(pid)], { encoding: "utf8" }).stdout),
        warn: (reason) => say(`the server program ${key.slice(0, 10)} is heavy (${reason}): it answers and is left running`),
        notPorted: () => notPortedRoutes(topicsHome(), since(), l.routesMs),
        integrity: integrityInChild,
        sleep,
        now: Date.now,
      },
      l,
      true,
    );
    if (!signal) return;
    if (await leave(pid, key, signal, told)) return;
    await sleep(l.windowMs);
  }
}

/**
 * The sentinel's way back. False when the server is left running: it still
 * answers and there is no other program, so a restart would only bring the same
 * one back.
 */
async function leave(pid: number, key: string, signal: Signal, told: Set<string>): Promise<boolean> {
  if (signal.drain && !hasWayBack(topicsHome(), key, running())) {
    // Nothing stops it, so its end later is a new failure.
    writeVerdict({ pid, ok: true, reason: `left running: ${signal.reason}`, at: new Date().toISOString() });
    if (!told.has(signal.reason)) say(`the server program ${key.slice(0, 10)} has a problem (${signal.reason}) and there is no previous one: it is left running`);
    told.add(signal.reason);
    return false;
  }
  failure(pid, key, signal.reason);
  const state = readState();
  if (signal.drain && state?.pid === pid) await drain(pid, state, seconds("TOPICS_SENTINEL_DRAIN_S", 1800));
  if (signal.reason.startsWith("healthz failed")) keepEvidence(pid);
  await stop(pid);
  return true;
}

export function checkTiming(): CheckTiming {
  return {
    // Real starts take over 45 s now and then (9 of 247 measured).
    bootMs: seconds("TOPICS_ENGINE_BOOT_S", 120),
    prepareMs: seconds("TOPICS_ENGINE_PREPARE_S", 600),
    stableMs: seconds("TOPICS_ENGINE_STABLE_S", 60),
    everyMs: seconds("TOPICS_ENGINE_EVERY_S", 2),
    strikes: 3,
  };
}

async function check(pid: number, key: string, root: string): Promise<void> {
  const verdict = await judge(
    pid,
    {
      state: readState,
      alive: () => alive(pid),
      problem: (state) => healthProblem(state, probe),
      busy: databaseBusy,
      sleep,
      now: Date.now,
    },
    checkTiming(),
  );
  if (!verdict) return;
  if (verdict.ok) {
    markHealthy(topicsHome(), key, root);
    writeVerdict({ pid, ...verdict, at: new Date().toISOString() });
    await deliver(readState());
    return watchHealthy(pid, key);
  }
  failure(pid, key, verdict.reason);
  keepEvidence(pid);
  await stop(pid);
}

/**
 * The supervisor saw the server end. A stop somebody asks for ends with 0, a
 * restart with 76, and 75 says another server holds the data. A program that
 * never passed a boot check, or has nothing to go back to, counts at once; a
 * proven one gets a second chance within the hour.
 */
function exited(pid: number, key: string, code: number): void {
  if ([0, 75, 76].includes(code)) return;
  const said = readJson<Verdict>(verdictPath());
  // Already judged: the check or the sentinel stopped it.
  if (said?.pid === pid && !said.ok) return;
  const home = topicsHome();
  const proven = healthyKeys(home).includes(key) && hasWayBack(home, key, running());
  const reason = proven ? unaskedExit(home, code, Date.now(), limits()) : `the process ended without being asked (code ${code})`;
  if (reason) failure(pid, key, reason);
}

/** Cargo, only when this machine has no program at all and CI gives none. */
function build(tree: string, key: string): void {
  console.error("[server-engine] building the Rust server (cargo build --release)...");
  const commit = spawnSync("git", ["-C", tree, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const env = { ...process.env, TOPICS_PROGRAM_KEY: key, TOPICS_PROGRAM_COMMIT: commit };
  // Its output goes to stderr: stdout is the answer to the supervisor.
  const cargo = spawnSync("cargo", ["build", "--release", "--manifest-path", join(tree, "server-rs/Cargo.toml")], { stdio: ["ignore", 2, 2], env });
  if (cargo.status !== 0) throw new Error("the build of the Rust server failed");
  install(join(tree, "server-rs/target/release", BINARY_NAME), key);
}

/** The program to run on `tree`, as "<key>\t<folder to start on>\t<path>". Throws when none may start now. */
export function programToRun(tree: string): string {
  const own = keyOfTree(tree);
  if (own && !isHere(own)) {
    try {
      const given = process.env.TOPICS_RUST_FRONT_BIN;
      if (given) install(given, own);
      else ensure(tree, "HEAD");
    } catch (error) {
      console.error(`[server-engine] ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const home = topicsHome();
  let key = choose(home, candidates(own));
  if (!key) {
    if (!own) throw new Error(`no program key in ${tree} and no program kept on this machine`);
    build(tree, own);
    key = own;
  }
  if (onHold(home, key, Date.now())) throw new Error(`the program ${key.slice(0, 10)} failed too often and there is no previous one: waiting`);
  if (key !== own) console.error(`[server-engine] running the program ${key.slice(0, 10)} of a previous version`);
  // A later release with the same program, switched on by a release.sh of before the refusal:
  // `current` goes back too, or the hourly round asks for a restart for ever.
  if (own && key !== own && rejectedKeys(home).includes(own)) releaseGoesBack(own);
  if (readText(runningPath()) !== key) {
    forgetSignals(home);
    mkdirSync(home, { recursive: true });
    writeFileSync(runningPath(), `${key}\n`);
  }
  return `${key}\t${rootOf(key, tree)}\t${runPath(key)}`;
}

async function toPrevious(now: boolean): Promise<void> {
  if (!supervisorPid()) throw new Error("no start-prod.sh is running");
  const state = readState();
  const key = readText(runningPath());
  if (!state || !key || !alive(state.pid)) throw new Error("no server is running");
  if (!hasWayBack(topicsHome(), key, running())) throw new Error("there is no previous program on this machine");
  failure(state.pid, key, "asked by hand");
  const asked = await call(state, now ? "/__daemon/shutdown" : "/__daemon/restart-when-idle?zeroTurns=1", "POST");
  if (asked.status !== 202) throw new Error(`the running server refused the restart (${asked.status}): the previous program starts at its next restart`);
  console.log(now ? "restarting..." : "waiting for the turns in flight to finish, then restarting...");
  for (const end = Date.now() + seconds("TOPICS_ENGINE_WAIT_S", 2000); Date.now() < end; await sleep(1000)) {
    const verdict = readJson<Verdict>(verdictPath());
    if (verdict && verdict.pid !== state.pid) {
      if (verdict.ok) return console.log(`on the previous program (pid ${verdict.pid}). Try the other again with: bun run server:retry`);
      throw new Error(`the previous program failed too: ${verdict.reason}`);
    }
  }
  throw new Error("no verdict in time: check the supervisor log");
}

async function status(): Promise<void> {
  const state = readState();
  const up = state && alive(state.pid) ? `pid ${state.pid}, port ${state.port}, program ${readText(runningPath())?.slice(0, 10) ?? "unknown"}` : "nothing";
  console.log(`running:  ${up}`);
  if (up !== "nothing") console.log(`health:   ${(await healthProblem(state!)) ?? "ok"}`);
  const short = (keys: string[]) => keys.map((key) => key.slice(0, 10)).join(", ") || "none";
  console.log(`healthy:  ${short(healthyKeys(topicsHome()))}\ngiven up: ${short(rejectedKeys(topicsHome()))}`);
  const verdict = readJson<Verdict>(verdictPath());
  if (verdict) console.log(`last check: ${verdict.ok ? "passed" : "FAILED"} at ${verdict.at} (${verdict.reason})`);
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const flag = (name: string) => rest[rest.indexOf(name) + 1] ?? "";
  if (command === "program" && rest[0]) return console.log(programToRun(rest[0]));
  if (command === "check") return check(Number(flag("--pid")), flag("--key"), flag("--root"));
  if (command === "exited") return exited(Number(flag("--pid")), flag("--key"), Number(flag("--code")));
  if (command === "previous") return toPrevious(rest.includes("--now"));
  if (command === "retry") return forgetFailures(topicsHome());
  if (command === "status") return status();
  if (command === "integrity" && rest[0]) return console.log(JSON.stringify(integrityFindings(rest[0])));
  throw new Error("usage: server-engine.ts status | previous [--now] | retry");
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
