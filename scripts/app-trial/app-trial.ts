#!/usr/bin/env bun
/**
 * The trial of the BUILT desktop app, which has no Bun (RUSTSRV-13), on the
 * system it runs on: macOS, Windows or Linux.
 *
 *   bun scripts/app-trial/app-trial.ts <previous package> <current package> <log folder>
 *
 * `previous` is a published package with the Bun server, `current` the package of
 * this commit. In order: the previous app writes data, the current one is put over
 * it, then it opens and reads that data, stops when asked, starts its server
 * again when it dies, and offers «Retry» when it cannot.
 *
 * It installs and removes Topics: a hosted runner only, never a computer somebody
 * uses (on a Mac with Topics open it would reach the real server).
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { linuxWebview, openWindowsInspectorPort, windowsWebview, type Webview } from "../update-trial/webview";

const [previousPackage, currentPackage, logArgument] = process.argv.slice(2);
if (!previousPackage || !currentPackage || !logArgument) {
  console.error("usage: app-trial.ts <previous package> <current package> <log folder>");
  process.exit(2);
}
// A GitHub-hosted runner and nothing else, with no way to insist: `CI` is set in many shells of a person.
if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
  console.error("app-trial installs Topics, erases its data and kills its processes: GitHub-hosted runners only");
  process.exit(2);
}

const OS = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
const logs = resolve(logArgument);
mkdirSync(logs, { recursive: true });
/** The loopback proxy of the shell (`PROXY_PORT`), in front of the server it started. */
const API = "http://127.0.0.1:13333";
const APP_DATA =
  OS === "windows"
    ? join(process.env.APPDATA!, "io.armonia.topics.tauri")
    : OS === "macos"
      ? join(homedir(), "Library/Application Support/io.armonia.topics.tauri")
      : join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "io.armonia.topics.tauri");
const DATA = join(APP_DATA, "data-standalone");

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const step = (text: string) => console.log(`\n=== ${text}`);
const note = (text: string) => console.log(`--  ${text}`);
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
  args: string;
}

function processes(): Proc[] {
  if (OS === "windows") {
    const script = "Get-CimInstance Win32_Process | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
    const rows = JSON.parse(run("powershell.exe", ["-NoProfile", "-Command", script])) as { ProcessId: number; ExecutablePath: string | null; CommandLine: string | null }[];
    return rows.map((r) => ({ pid: r.ProcessId, args: `${r.ExecutablePath ?? ""} ${r.CommandLine ?? ""}` }));
  }
  return run("ps", ["-axww", "-o", "pid=,stat=,args="])
    .split("\n")
    .flatMap((line) => {
      const [, pid, stat, args] = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
      // A zombie is over: it only waits to be collected.
      return pid && !stat.startsWith("Z") ? [{ pid: Number(pid), args }] : [];
    });
}

const SERVER_PROGRAM = /(?:^|[\\/])topics-server(-rust)?(?:\.exe)?(?=$|[\s"])/;
const oldDaemon = (p: Proc) => SERVER_PROGRAM.exec(p.args)?.[1] === undefined && SERVER_PROGRAM.test(p.args) && p.args.includes("--ai-bridge-daemon");
const APP_PROGRAM = OS === "windows" ? /[\\/]Topics[\\/]app\.exe/i : OS === "macos" ? /\/Topics\.app\/Contents\/MacOS\/app(?=$|\s)/ : /(?:^|\/)usr\/bin\/app(?=$|\s)/;
const appRuns = () => processes().some((p) => APP_PROGRAM.test(p.args));

/** Every server alive, whoever started it. A daemon or an MCP bridge of the same binary is no server. */
function servers(): { pid: number; program: "bun" | "rust" }[] {
  return processes().flatMap((p) => {
    const found = SERVER_PROGRAM.exec(p.args);
    if (!found || p.args.includes("--ai-bridge-daemon") || p.args.includes("--topics-mcp-bridge")) return [];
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
    asRoot(["apt-get", "install", "-y", "--allow-downgrades", resolve(file)]);
    return "/usr/bin/app";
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
  view: Webview | null;
  quitFile: string;
  log: string;
}

let launches = 0;
let current: App | null = null;

/** Starts the app; on Linux through the driver of its page, which is how its buttons are pressed. */
async function launch(app: string, label: string): Promise<App> {
  current?.view?.close();
  const quitFile = join(logs, `quit-${++launches}`);
  const log = join(logs, `${String(launches).padStart(2, "0")}-${label}.log`);
  rmSync(quitFile, { force: true });
  const env = { ...process.env, TOPICS_QUIT_FILE: quitFile, TOPICS_AUTO_UPDATE: "0", RUST_BACKTRACE: "1" };
  let view: Webview | null = OS === "windows" ? windowsWebview : null;
  if (OS === "linux") view = await linuxWebview(app, env, log);
  else {
    const out = openSync(log, "w");
    spawn(app, [], { stdio: ["ignore", out, out], detached: OS !== "windows", env }).unref();
  }
  await until("the app is running", 60, appRuns);
  current = { view, quitFile, log };
  return current;
}

/** The app answers through its proxy, with one server alive, of the given program. */
async function serving(app: App, program: "bun" | "rust", seconds = 180) {
  await until(`the ${program} server answers through the app`, seconds, async () => {
    if (!appRuns()) throw new Failed(`the app ended before answering (${basename(app.log)})`);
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
  await until("the app ends when asked", 60, () => !appRuns());
  await until(`no server is left after the quit`, 30, () => servers().length === 0);
  app.view?.close();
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
    for (const p of processes().filter((p) => APP_PROGRAM.test(p.args))) kill(p.pid, "SIGTERM");
  }
  // On Windows the installer already ran over the running app: ending it is its job.
  await until("the previous app is gone after the update", 60, () => !appRuns());
  await until("the previous server is gone after the update", 60, () => servers().length === 0);
  old.view?.close();
  ok("nothing of the previous server is left running");
}

async function upgrade(previous: string, next: string): Promise<string> {
  rmSync(APP_DATA, { recursive: true, force: true });
  written.length = 0;
  step(`install ${basename(previous)} and write data with Bun`);
  let app = install(previous);
  const old = await launch(app, "previous-bun");
  await serving(old, "bun");
  await write("written by bun before the update · città 漢字");
  await write("second chat of bun");
  await readsAll();

  step(`update to ${basename(next)}`);
  app = install(next);
  await endPrevious(old);

  step("first start of the new version: it opens and reads what Bun wrote");
  const fresh = await launch(app, "current-first-start");
  await serving(fresh, "rust", 300);
  await readsAll();
  check(readdirSync(join(DATA, "data")).some((f) => f.includes(".before-rust-")), "a copy of the database was kept before the first start of Rust");
  await write("written by rust after the update");
  // No session runs in it here, so the chat daemon of the old version has to leave.
  await until("the chat daemon of the old version is gone", 150, () => !processes().some(oldDaemon));
  ok("no chat daemon of the old version is left");

  step("it stops when asked, and starts again");
  await quit(fresh);
  const again = await launch(app, "current-second-start");
  await serving(again, "rust");
  await readsAll();
  check(!processes().some((p) => SERVER_PROGRAM.test(p.args) && !/topics-server-rust/.test(p.args)), "the second start finds nothing of the old server");
  await quit(again);
  return app;
}

/** Makes the installed Rust server a program that fails at once, and puts it back. */
function breakServer(app: string): () => void {
  const server = join(app, "..", OS === "windows" ? "topics-server-rust.exe" : "topics-server-rust");
  const kept = join(logs, "topics-server-rust.kept");
  copyFileSync(server, kept);
  const put = (from: string) => {
    if (OS === "windows") copyFileSync(from, server);
    else {
      asRoot(["cp", from, server]);
      asRoot(["chmod", "755", server]);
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

/** «Retry» is in the box of the notice, which the notice line opens: as a person reaches it. */
const PRESS_RETRY = `(() => {
  const button = document.querySelector('[data-testid="server-notice-retry"]');
  if (button) {
    button.click();
    return true;
  }
  const line = document.querySelector('[data-testid="system-notice"]');
  if (line && line.getAttribute('aria-expanded') !== 'true') line.click();
  return null;
})()`;

async function failures(app: string) {
  step("the server dies while the app runs: it is started again by itself");
  const crash = await launch(app, "server-dies");
  await serving(crash, "rust");
  await write("written before the crash");
  const first = servers()[0].pid;
  kill(first, "SIGKILL");
  await until("another server takes its place", 60, () => servers().some((s) => s.program === "rust" && s.pid !== first));
  await serving(crash, "rust");
  await readsAll();
  await write("written after the crash");
  await quit(crash);

  step("the server does not start at all: the app says so and offers Retry");
  const restore = breakServer(app);
  let restored = false;
  try {
    const broken = await launch(app, "server-broken");
    await until("the shell stops trying and waits for the person", 120, () => readFileSync(broken.log, "utf8").includes("[sidecar] Stranded"));
    check(servers().length === 0, `no server is left running (${listed()})`);
    check(appRuns(), "the app is still open");
    restore();
    restored = true;
    await sleep(5000);
    check(servers().length === 0, "nothing is started until the person asks");
    if (broken.view) {
      await until("the app says its server cannot start", 90, () => broken.view!.evaluate("document.querySelector('[data-testid=\"server-notice\"]') ? true : null"));
      ok("the app says it cannot start its server");
      await until("«Retry» is pressed", 30, () => broken.view!.evaluate(PRESS_RETRY));
      ok("pressed «Retry» in the app's own notice");
      await serving(broken, "rust");
      await readsAll();
      ok("«Retry» brought the server back");
    } else note("macOS has no driver for the page: the wait for «Retry» is proved by the shell, the button by tests/e2e/server-notice.spec.ts");
    await quit(broken);
  } finally {
    if (!restored) restore();
  }
}

function cleanUp() {
  current?.view?.close();
  for (const p of processes()) if (APP_PROGRAM.test(p.args) || SERVER_PROGRAM.test(p.args) || /topics-ai-bridge/.test(p.args)) kill(p.pid, "SIGKILL");
}

/** What says why, printed where the run is read. */
function evidence() {
  console.log(`\nservers alive: ${listed()}`);
  for (const file of readdirSync(logs).filter((f) => f.endsWith(".log")).sort().slice(-2)) {
    console.log(`\n--- ${file} (the last lines that are not requests)`);
    console.log(readFileSync(join(logs, file), "utf8").split("\n").filter((l) => !l.includes("[HTTP]")).slice(-80).join("\n"));
  }
}

// Windows has two installers and each kind updates with its own: both are tried.
const pairs = previousPackage.split(",").map((previous, i) => [previous, currentPackage.split(",")[i]] as const);
// Before the `try`: its clean-up kills what it finds, and nothing found here is ours.
if (appRuns() || servers().length > 0) {
  console.error(`FAIL app-trial: Topics already runs on this machine (${listed()}), nothing was touched`);
  process.exit(2);
}

try {
  if (OS === "windows") openWindowsInspectorPort();
  for (const [previous, next] of pairs) {
    const app = await upgrade(previous, next);
    await failures(app);
    uninstall(next, app);
  }
  console.log(`\nPASS app-trial on ${OS}`);
  cleanUp();
  process.exit(0);
} catch (error) {
  console.error(`\nFAIL app-trial on ${OS}: ${error instanceof Failed ? error.message : (error as Error).stack}`);
  evidence();
  cleanUp();
  process.exit(1);
}
