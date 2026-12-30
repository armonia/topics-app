#!/usr/bin/env bun
/**
 * The trial of the BUILT desktop app with the Rust server on (RUSTSRV-13), on the
 * system it runs on: macOS, Windows or Linux.
 *
 *   bun scripts/app-trial/app-trial.ts <previous package> <current package> <log folder>
 *
 * `previous` is a published package with the Bun server, `current` the package of
 * this commit. In order: the previous app writes data, the current one is put over
 * it, then start, stop, and the way back to Bun when the Rust server fails.
 *
 * It installs and removes Topics: a hosted runner only, never a computer somebody
 * uses (on a Mac with Topics open it would reach the real server).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const [previousPackage, currentPackage, logArgument] = process.argv.slice(2);
if (!previousPackage || !currentPackage || !logArgument) {
  console.error("usage: app-trial.ts <previous package> <current package> <log folder>");
  process.exit(2);
}
if (process.env.CI !== "true" && process.env.TOPICS_APP_TRIAL !== "1") {
  console.error("app-trial installs Topics and kills its processes: run it on a CI runner (TOPICS_APP_TRIAL=1 to insist)");
  process.exit(2);
}

const OS = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
const logs = resolve(logArgument);
mkdirSync(logs, { recursive: true });
/** The loopback proxy of the shell (`PROXY_PORT`), in front of whichever server it started. */
const API = "http://127.0.0.1:13333";
const APP_DATA =
  OS === "windows"
    ? join(process.env.APPDATA!, "io.armonia.topics.tauri")
    : OS === "macos"
      ? join(homedir(), "Library/Application Support/io.armonia.topics.tauri")
      : join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "io.armonia.topics.tauri");
const DATA = join(APP_DATA, "data-standalone");
const MARKER = join(DATA, "server-fallback");

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const step = (text: string) => console.log(`\n=== ${text}`);
const ok = (text: string) => console.log(`ok  ${text}`);

class Failed extends Error {}
function check(condition: unknown, text: string): asserts condition {
  if (!condition) throw new Failed(text);
  ok(text);
}

function run(command: string, args: string[], allowed: number[] = [0]): string {
  const done = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (done.error || !allowed.includes(done.status ?? -1)) {
    throw new Failed(`${command} ${args.join(" ")}: exit ${done.status} ${done.error?.message ?? ""}\n${done.stdout}\n${done.stderr}`);
  }
  return done.stdout;
}
const asRoot = (args: string[]) => (process.getuid?.() === 0 ? run(args[0], args.slice(1)) : run("sudo", args));

async function until<T>(what: string, seconds: number, probe: () => T | Promise<T>): Promise<NonNullable<T>> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const found = await probe();
    if (found) return found as NonNullable<T>;
    if (Date.now() > deadline) throw new Failed(`${what}: still not after ${seconds} s`);
    await sleep(500);
  }
}

// ── processes ───────────────────────────────────────────────────────────────

interface Proc {
  pid: number;
  path: string;
  args: string;
}

function processes(): Proc[] {
  if (OS === "windows") {
    const script = "Get-CimInstance Win32_Process | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
    const rows = JSON.parse(run("powershell.exe", ["-NoProfile", "-Command", script])) as { ProcessId: number; ExecutablePath: string | null; CommandLine: string | null }[];
    return rows.map((r) => ({ pid: r.ProcessId, path: r.ExecutablePath ?? "", args: r.CommandLine ?? "" }));
  }
  return run("ps", ["-axww", "-o", "pid=,stat=,args="])
    .split("\n")
    .flatMap((line) => {
      const [, pid, stat, args] = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
      // A zombie is over: it only waits to be collected.
      return pid && !stat.startsWith("Z") ? [{ pid: Number(pid), path: args, args }] : [];
    });
}

/** Every server alive, whoever started it. The chat daemon is the Bun binary too, and no server. */
function servers(): { pid: number; program: "bun" | "rust" }[] {
  return processes().flatMap((p) => {
    const found = /(?:^|[\\/])topics-server(-rust)?(?:\.exe)?(?=$|[\s"])/.exec(p.path);
    if (!found || p.args.includes("--ai-bridge-daemon")) return [];
    return [{ pid: p.pid, program: found[1] ? ("rust" as const) : ("bun" as const) }];
  });
}
const listed = () => servers().map((s) => `${s.program}:${s.pid}`).join(" ") || "none";

function kill(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
}

// ── install ─────────────────────────────────────────────────────────────────

/** Puts a package over what is there, and answers the program of the app. */
function install(file: string): string {
  const name = basename(file);
  if (name.endsWith(".deb")) {
    asRoot(["dpkg", "-i", resolve(file)]);
    const pkg = run("dpkg-deb", ["-f", file, "Package"]).trim();
    const files = run("dpkg", ["-L", pkg]).split("\n");
    const server = files.find((f) => f.endsWith("/topics-server"));
    if (!server) throw new Failed(`${name}: no topics-server inside`);
    return join(server, "..", "app");
  }
  if (name.endsWith(".dmg")) {
    const mount = join(tmpdir(), "app-trial-dmg");
    mkdirSync(mount, { recursive: true });
    run("hdiutil", ["attach", resolve(file), "-nobrowse", "-quiet", "-mountpoint", mount]);
    try {
      // Replaced whole, as the updater does: the old app may still be running.
      asRoot(["rm", "-rf", "/Applications/Topics.app"]);
      asRoot(["ditto", join(mount, "Topics.app"), "/Applications/Topics.app"]);
    } finally {
      run("hdiutil", ["detach", mount, "-quiet", "-force"]);
    }
    return "/Applications/Topics.app/Contents/MacOS/app";
  }
  // The two Windows installers, silent, as the updater runs them.
  if (name.endsWith(".msi")) run("msiexec.exe", ["/i", resolve(file), "/qn", "/norestart"], [0, 3010]);
  else run(resolve(file), ["/S"]);
  const roots = [process.env.ProgramFiles!, process.env.LOCALAPPDATA!].map((r) => join(r, "Topics"));
  const found = roots.map((r) => join(r, "app.exe")).find((p) => existsSync(p));
  if (!found) throw new Failed(`${name}: app.exe is in none of ${roots.join(", ")}`);
  return found;
}

function uninstall(file: string, app: string) {
  if (OS !== "windows") return;
  if (file.endsWith(".msi")) run("msiexec.exe", ["/x", resolve(file), "/qn", "/norestart"], [0, 3010, 1605]);
  else run(join(app, "..", "uninstall.exe"), ["/S"]);
}

// ── the app ─────────────────────────────────────────────────────────────────

interface App {
  child: ChildProcess;
  quitFile: string;
  log: string;
  gone: () => boolean;
}

let launches = 0;
let current: App | null = null;

function launch(app: string, label: string): App {
  const quitFile = join(logs, `quit-${++launches}`);
  const log = join(logs, `${String(launches).padStart(2, "0")}-${label}.log`);
  rmSync(quitFile, { force: true });
  const out = openSync(log, "w");
  const child = spawn(app, [], {
    stdio: ["ignore", out, out],
    detached: OS !== "windows",
    env: { ...process.env, TOPICS_QUIT_FILE: quitFile, TOPICS_AUTO_UPDATE: "0", RUST_BACKTRACE: "1" },
  });
  let over = false;
  child.on("exit", () => (over = true));
  child.on("error", () => (over = true));
  current = { child, quitFile, log, gone: () => over };
  return current;
}

/** The app answers through its proxy, with one server alive, of the given program. */
async function serving(app: App, program: "bun" | "rust", seconds = 180) {
  await until(`the ${program} server answers through the app`, seconds, async () => {
    if (app.gone()) throw new Failed(`the app ended before answering (${basename(app.log)})`);
    if (!servers().some((s) => s.program === program)) return false;
    try {
      const answer = await fetch(`${API}/api/topics`, { signal: AbortSignal.timeout(3000) });
      return answer.status === 200;
    } catch {
      return false;
    }
  });
  // A second server would take a moment to die or to show.
  await sleep(3000);
  const alive = servers();
  check(alive.length === 1 && alive[0].program === program, `one server alive and it is ${program} (${listed()})`);
  const page = await fetch(`${API}/`, { signal: AbortSignal.timeout(5000) });
  check(page.status === 200, `the page of the app is served (GET / ${page.status})`);
}

/** The tray's quit: the app ends and takes its server with it. */
async function quit(app: App) {
  writeFileSync(app.quitFile, "quit\n");
  await until("the app ends when asked", 60, () => app.gone());
  await until(`no server is left after the quit`, 30, () => servers().length === 0);
  ok("the app quit and left no server");
}

// ── data ────────────────────────────────────────────────────────────────────

async function call(path: string, body?: unknown): Promise<any> {
  const answer = await fetch(`${API}${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await answer.text();
  if (!answer.ok) throw new Failed(`${body ? "POST" : "GET"} ${path}: ${answer.status} ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

const written: string[] = [];

/** A chat, made through the running app. */
async function write(name: string) {
  await call("/api/topics", { name });
  written.push(name);
  ok(`wrote the chat "${name}"`);
}

async function readsAll() {
  const answer = await call("/api/topics");
  const names = new Set((Array.isArray(answer) ? answer : Object.values<any>(answer.topics ?? answer)).map((t: any) => t?.name));
  const missing = written.filter((name) => !names.has(name));
  check(missing.length === 0, `all ${written.length} chats are read back${missing.length ? `, missing: ${missing.join(", ")}` : ""}`);
}

// ── the trial ───────────────────────────────────────────────────────────────

/** The old app and its server end the way the system's update ends them. */
async function endPrevious(old: App) {
  if (OS === "macos") run("osascript", ["-e", 'tell application id "io.armonia.topics.tauri" to quit']);
  // On Linux the published app has no quit a script can give: it and its server are asked to stop.
  if (OS === "linux") {
    for (const s of servers()) kill(s.pid, "SIGTERM");
    kill(old.child.pid!, "SIGTERM");
  }
  // On Windows the installer already ran over the running app: ending it is its job.
  await until("the previous app is gone after the update", 60, () => old.gone());
  await until("the previous server is gone after the update", 60, () => servers().length === 0);
  ok("nothing of the previous version is left running");
}

function forget() {
  rmSync(APP_DATA, { recursive: true, force: true });
  written.length = 0;
}

async function upgrade(previous: string, next: string): Promise<string> {
  forget();
  step(`install ${basename(previous)} and write data with Bun`);
  let app = install(previous);
  const old = launch(app, "previous-bun");
  await serving(old, "bun");
  await write("written by bun before the update");
  await write("second chat of bun");
  await readsAll();

  step(`update to ${basename(next)}`);
  app = install(next);
  await endPrevious(old);

  step("first start of the new version: Rust, and the data of Bun");
  const fresh = launch(app, "current-first-start");
  await serving(fresh, "rust", 300);
  await readsAll();
  check(!existsSync(MARKER), "the app did not fall back to Bun");
  check(readdirSync(join(DATA, "data")).some((f) => f.includes(".before-rust-")), "a copy of the database was kept before the first start of Rust");
  await write("written by rust after the update");

  step("stop when asked, start again");
  await quit(fresh);
  const again = launch(app, "current-second-start");
  await serving(again, "rust");
  await readsAll();
  await quit(again);
  return app;
}

/** Makes the installed Rust server a program that fails at once, and puts it back. */
function breakRust(app: string): () => void {
  const rust = join(app, "..", OS === "windows" ? "topics-server-rust.exe" : "topics-server-rust");
  const kept = join(logs, "topics-server-rust.kept");
  copyFileSync(rust, kept);
  const put = (from: string) => {
    if (OS === "windows") copyFileSync(from, rust);
    else {
      asRoot(["cp", from, rust]);
      asRoot(["chmod", "755", rust]);
    }
  };
  let broken = join(logs, "broken-server");
  if (OS === "windows") broken = join(process.env.SystemRoot!, "System32", "find.exe");
  else {
    writeFileSync(broken, "#!/bin/sh\nexit 1\n");
    chmodSync(broken, 0o755);
  }
  put(broken);
  return () => {
    put(kept);
    rmSync(kept);
  };
}

async function fallback(app: string) {
  step("the Rust server dies while the app runs");
  rmSync(MARKER, { force: true });
  const crash = launch(app, "fallback-crash");
  await serving(crash, "rust");
  await write("written before the crash");
  for (const s of servers()) kill(s.pid, "SIGKILL");
  await serving(crash, "bun");
  check(existsSync(MARKER), `the way back to Bun is remembered (${readFileSync(MARKER, "utf8").trim()})`);
  await readsAll();
  await write("written by bun after the fallback");
  await quit(crash);

  step("the next start of the same version goes straight to Bun");
  const remembered = launch(app, "fallback-remembered");
  await serving(remembered, "bun");
  await readsAll();
  await quit(remembered);

  step("the Rust server does not start at all");
  rmSync(MARKER, { force: true });
  const restore = breakRust(app);
  try {
    const broken = launch(app, "fallback-no-start");
    await serving(broken, "bun");
    check(existsSync(MARKER), "the way back to Bun is remembered");
    await readsAll();
    await quit(broken);
  } finally {
    restore();
  }
}

function cleanUp() {
  if (current && !current.gone()) kill(current.child.pid!, "SIGKILL");
  for (const s of servers()) kill(s.pid, "SIGKILL");
}

/** What says why, printed where the run is read. */
function evidence() {
  console.log(`\nservers alive: ${listed()}`);
  for (const file of readdirSync(logs).filter((f) => f.endsWith(".log")).sort().slice(-2)) {
    console.log(`\n--- ${file} (last 80 lines)`);
    console.log(readFileSync(join(logs, file), "utf8").split("\n").slice(-80).join("\n"));
  }
}

// Windows has two installers and each kind updates with its own: both are tried.
const pairs = previousPackage.split(",").map((previous, i) => [previous, currentPackage.split(",")[i]] as const);
try {
  for (const [previous, next] of pairs) {
    const app = await upgrade(previous, next);
    await fallback(app);
    uninstall(next, app);
  }
  console.log(`\nPASS app-trial on ${OS}`);
  process.exit(0);
} catch (error) {
  console.error(`\nFAIL app-trial on ${OS}: ${error instanceof Failed ? error.message : (error as Error).stack}`);
  evidence();
  cleanUp();
  process.exit(1);
}
