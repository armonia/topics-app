#!/usr/bin/env bun
/**
 * Does the PUBLISHED desktop app update ITSELF to a given release, data intact?
 * On the system it runs on: macOS, Windows or Linux.
 *
 *   bun scripts/update-trial/update-trial.ts <from folder> <to folder> <log folder>
 *
 * `from` holds the packages of a published release. `to` holds the updater
 * packages of the release to reach (a draft too) with its `latest.json`. The
 * installed app is left to its own updater: it asks github.com as always, and on
 * the runner that name is this machine (mirror.ts). The signature it checks is
 * the real one, and a package with one byte changed is tried first.
 *
 * From 3.0 the server must be the Rust one, below it the Bun one, on both sides
 * of the update: the trial can be proved between two published releases before the
 * draft exists, and a release on Rust can start from another one on Rust.
 *
 * It installs Topics, edits the hosts file, trusts a certificate and kills
 * processes: a hosted runner only, never a computer somebody uses.
 */
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { linuxWebview, openWindowsInspectorPort, windowsWebview, windowsWebviewState, type Webview } from "./webview";

const [fromArgument, toArgument, logArgument] = process.argv.slice(2);
if (!fromArgument || !toArgument || !logArgument) {
  console.error("usage: update-trial.ts <from folder> <to folder> <log folder>");
  process.exit(2);
}
// A GitHub-hosted runner and nothing else, with no way to insist: `CI` is set in many shells of a person,
// and this erases the data of the installed Topics.
if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
  console.error("update-trial installs Topics, erases its data and rewrites the hosts file: GitHub-hosted runners only");
  process.exit(2);
}

const OS = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
const fromFolder = resolve(fromArgument);
const toFolder = resolve(toArgument);
const logs = resolve(logArgument);
mkdirSync(logs, { recursive: true });
const work = join(tmpdir(), `update-trial-${process.pid}`);
mkdirSync(work, { recursive: true });

const IDENTIFIER = "io.armonia.topics.tauri";
/** The loopback proxy of the shell (`PROXY_PORT`), in front of whichever server it started. */
const API = "http://127.0.0.1:13333";
const APP_DATA =
  OS === "windows"
    ? join(process.env.APPDATA!, IDENTIFIER)
    : OS === "macos"
      ? join(homedir(), "Library/Application Support", IDENTIFIER)
      : join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), IDENTIFIER);
/** Where the shell keeps its own log and settings: the same folder except on Linux. */
const APP_CONFIG = OS === "linux" ? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), IDENTIFIER) : APP_DATA;
const DATA = join(APP_DATA, "data-standalone");
const DATABASE = join(DATA, "data", "topics.db");
const HOSTS = OS === "windows" ? join(process.env.SystemRoot!, "System32", "drivers", "etc", "hosts") : "/etc/hosts";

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
const isRoot = () => process.getuid?.() === 0;
const asRoot = (args: string[]) => (OS === "windows" || isRoot() ? run(args[0], args.slice(1)) : run("sudo", args));
const powershell = (script: string) => run("powershell.exe", ["-NoProfile", "-Command", script]);

async function until<T>(what: string, seconds: number, probe: () => T | Promise<T>): Promise<NonNullable<T>> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const found = await probe();
    if (found) return found as NonNullable<T>;
    if (Date.now() > deadline) throw new Failed(`${what}: still not after ${seconds} s`);
    await sleep(1000);
  }
}

// ── the releases ────────────────────────────────────────────────────────────

const manifest = JSON.parse(readFileSync(join(toFolder, "latest.json"), "utf8")) as { version: string; platforms: Record<string, { url: string; signature: string }> };
const TARGET = manifest.version;
const engineOf = (version: string): "rust" | "bun" => (Number(version.split(".")[0]) >= 3 ? "rust" : "bun");
const EXPECTED = engineOf(TARGET);

interface Kind {
  name: string;
  /** The installer of the `from` release, and the updater platform the installed app will ask for. */
  installer: RegExp;
  platform: string;
}
const KINDS: Kind[] =
  OS === "windows"
    ? [
        { name: "msi", installer: /\.msi$/, platform: "windows-x86_64-msi" },
        { name: "nsis", installer: /-setup\.exe$/, platform: "windows-x86_64-nsis" },
      ]
    : OS === "macos"
      ? [{ name: "app", installer: /\.dmg$/, platform: `darwin-${process.arch === "arm64" ? "aarch64" : "x86_64"}-app` }]
      : [{ name: "deb", installer: /\.deb$/, platform: "linux-x86_64-deb" }];

function installerOf(kind: Kind): string {
  const found = readdirSync(fromFolder).filter((f) => kind.installer.test(f));
  check(found.length === 1, `one ${kind.name} installer to start from (${found.join(", ") || "none"})`);
  return join(fromFolder, found[0]);
}

/** What the draft says it serves for this system is really there, at a github.com address. */
function checkManifest(kind: Kind) {
  const entry = manifest.platforms[kind.platform];
  check(!!entry?.signature && !!entry.url, `latest.json ${TARGET} has ${kind.platform}, signed`);
  const url = new URL(entry.url);
  check(url.host === "github.com" && !url.pathname.includes("untagged"), `its package address is a public one of github.com (${url.pathname})`);
  check(existsSync(join(toFolder, basename(url.pathname))), `its package is among the downloaded assets (${basename(url.pathname)})`);
}

// ── github.com is this machine ──────────────────────────────────────────────

let hostsBefore: string | null = null;
let mirror: ChildProcess | null = null;
const requests = () => (existsSync(join(work, "requests.log")) ? readFileSync(join(work, "requests.log"), "utf8") : "");
const tamper = (on: boolean) => (on ? writeFileSync(join(work, "tamper"), "") : rmSync(join(work, "tamper"), { force: true }));
/** The packages asked for since `mark`, the manifest aside. */
const packagesAskedSince = (mark: number) => requests().slice(mark).split("\n").filter((l) => l.includes("/releases/") && !l.includes("latest.json"));

/** A certificate authority of this run, trusted by the system, and a certificate for github.com signed by it. */
function certificate() {
  const at = (name: string) => join(work, name);
  writeFileSync(at("ca.cnf"), "[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=Topics update trial CA\n[ext]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n");
  writeFileSync(at("leaf.cnf"), "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=github.com\n");
  writeFileSync(at("leaf.ext"), "basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:github.com\n");
  run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3", "-config", at("ca.cnf"), "-keyout", at("ca.key"), "-out", at("ca.crt")]);
  run("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-config", at("leaf.cnf"), "-keyout", at("leaf.key"), "-out", at("leaf.csr")]);
  run("openssl", ["x509", "-req", "-days", "3", "-in", at("leaf.csr"), "-CA", at("ca.crt"), "-CAkey", at("ca.key"), "-CAcreateserial", "-extfile", at("leaf.ext"), "-out", at("leaf.crt")]);
  if (OS === "windows") run("certutil.exe", ["-addstore", "-f", "Root", at("ca.crt")]);
  else if (OS === "macos") {
    // Spares the password dialog where macOS still lets the right be rewritten; some versions refuse it.
    spawnSync("sudo", ["-n", "security", "authorizationdb", "write", "com.apple.trust-settings.admin", "allow"]);
    const trusted = spawnSync("sudo", ["-n", "security", "add-trusted-cert", "-d", "-r", "trustRoot", "-k", "/Library/Keychains/System.keychain", at("ca.crt")], { encoding: "utf8", timeout: 60_000 });
    check(trusted.status === 0, `the system trusts the certificate of the run (exit ${trusted.status} ${trusted.stderr ?? ""} ${trusted.error?.message ?? ""})`);
  } else {
    asRoot(["cp", at("ca.crt"), "/usr/local/share/ca-certificates/topics-update-trial.crt"]);
    asRoot(["update-ca-certificates"]);
  }
}

function writeHosts(text: string) {
  if (OS === "windows" || isRoot()) return writeFileSync(HOSTS, text);
  writeFileSync(join(work, "hosts"), text);
  asRoot(["cp", join(work, "hosts"), HOSTS]);
}

async function redirectGithub() {
  step("github.com is this machine");
  certificate();
  // Some Windows images keep IIS's service listening.
  if (OS === "windows") spawnSync(`${process.env.SystemRoot}\\System32\\net.exe`, ["stop", "w3svc"]);
  const args = [process.execPath, join(import.meta.dir, "mirror.ts"), toFolder, join(work, "leaf.crt"), join(work, "leaf.key"), work];
  const out = openSync(join(logs, "mirror.log"), "a");
  const [command, ...rest] = OS === "windows" || isRoot() ? args : ["sudo", ...args];
  mirror = spawn(command, rest, { stdio: ["ignore", out, out] });
  hostsBefore = readFileSync(HOSTS, "utf8");
  if (OS === "macos") await redirectOnMac(hostsBefore);
  else writeHosts(`${hostsBefore}\n127.0.0.1 github.com\n::1 github.com\n`);
  await until("the mirror answers as github.com, with a certificate the system trusts", 30, () =>
    // curl asks the system's trust store, as the updater does.
    // Windows' own curl: the one of Git Bash reads a store of its own.
    spawnSync(OS === "windows" ? join(process.env.SystemRoot!, "System32", "curl.exe") : "curl", ["-fsS", "--noproxy", "*", ...(OS === "windows" ? ["--ssl-no-revoke"] : []), "-o", join(work, "probe.json"), "https://github.com/armonia/topics-app/releases/latest/download/latest.json"]).status === 0,
  );
  // The real github.com serves a latest.json too: only the mirror's own log says who answered.
  check(requests().includes("/latest.json 200"), "the mirror serves latest.json as github.com");
}

/** What the system resolver of the Mac answers, the one the app asks. */
const resolvedGithub = () => spawnSync("/usr/bin/dscacheutil", ["-q", "host", "-a", "name", "github.com"], { encoding: "utf8" }).stdout.replace(/\s+/g, " ").trim();

function forgetNames() {
  asRoot(["/usr/bin/dscacheutil", "-flushcache"]);
  asRoot(["killall", "-HUP", "mDNSResponder"]);
}

/**
 * The arm64 Mac image does not always honour the IPv4 line of the hosts file and
 * keeps answering with the real github.com. What held when measured there: the
 * name beside `localhost`, written after a reset. Repeated until the resolver
 * answers with loopback addresses only.
 */
async function redirectOnMac(original: string) {
  for (let attempt = 1; attempt <= 10; attempt++) {
    writeHosts(original);
    forgetNames();
    await sleep(5000);
    writeHosts(`${original}\n127.0.0.1 localhost github.com\n::1 localhost github.com\n`);
    forgetNames();
    await sleep(3000);
    const answer = resolvedGithub();
    note(`attempt ${attempt}, github.com resolves to: ${answer}`);
    const addresses = [...answer.matchAll(/ip(?:v6)?_address: (\S+)/g)].map((m) => m[1]);
    if (addresses.includes("127.0.0.1") && addresses.every((a) => a === "127.0.0.1" || a === "::1")) return;
  }
  throw new Failed("the resolver of this Mac still answers with the real github.com");
}

function restoreGithub() {
  if (hostsBefore !== null) writeHosts(hostsBefore);
  hostsBefore = null;
  if (mirror?.pid) {
    if (OS === "windows" || isRoot()) mirror.kill();
    else spawnSync("sudo", ["pkill", "-f", join(import.meta.dir, "mirror.ts")]);
  }
  mirror = null;
}

// ── processes ───────────────────────────────────────────────────────────────

interface Proc {
  pid: number;
  args: string;
}

function processes(): Proc[] {
  if (OS === "windows") {
    const rows = JSON.parse(powershell("Get-CimInstance Win32_Process | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress")) as { ProcessId: number; ExecutablePath: string | null; CommandLine: string | null }[];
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

const named = (program: string) => new RegExp(`(?:^|[\\\\/])${program}(?:\\.exe)?(?=$|[\\s"])`);
const BUN_PROGRAM = named("topics-server");
const RUST_PROGRAM = named("topics-server-rust");
const AI_BRIDGE = named("topics-ai-bridge");
const APP_PROGRAM = OS === "windows" ? /[\\/]Topics[\\/]app\.exe/i : OS === "macos" ? /\/Topics\.app\/Contents\/MacOS\/app(?=$|\s)/ : /(?:^|\/)usr\/bin\/app(?=$|\s)/;

/** Every server alive, whoever started it. The Bun chat daemon is the server binary too, and no server. */
interface ServerProc {
  pid: number;
  program: "bun" | "rust";
}
function servers(): ServerProc[] {
  return processes().flatMap((p): ServerProc[] => {
    if (RUST_PROGRAM.test(p.args)) return [{ pid: p.pid, program: "rust" }];
    if (BUN_PROGRAM.test(p.args) && !p.args.includes("--ai-bridge-daemon")) return [{ pid: p.pid, program: "bun" }];
    return [];
  });
}
const listed = () => servers().map((s) => `${s.program}:${s.pid}`).join(" ") || "none";
/** The server, its daemons and the app: what belongs to a version and has to leave with it. */
const owned = () => processes().filter((p) => [BUN_PROGRAM, RUST_PROGRAM, AI_BRIDGE, APP_PROGRAM].some((re) => re.test(p.args)));

function killAll() {
  for (const p of owned()) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

// ── install ─────────────────────────────────────────────────────────────────

/** Installs a package and answers the program of the app. */
function install(file: string): string {
  const name = basename(file);
  if (OS === "linux") {
    asRoot(["apt-get", "install", "-y", "--allow-downgrades", file]);
    return "/usr/bin/app";
  }
  if (OS === "macos") {
    const mount = join(work, "dmg");
    mkdirSync(mount, { recursive: true });
    run("hdiutil", ["attach", file, "-nobrowse", "-quiet", "-mountpoint", mount]);
    try {
      // As the person drags it: theirs, so the updater replaces it without asking for a password.
      run("rm", ["-rf", "/Applications/Topics.app"]);
      run("ditto", [join(mount, "Topics.app"), "/Applications/Topics.app"]);
    } finally {
      run("hdiutil", ["detach", mount, "-quiet", "-force"]);
    }
    return "/Applications/Topics.app/Contents/MacOS/app";
  }
  if (name.endsWith(".msi")) run("msiexec.exe", ["/i", file, "/qn", "/norestart"], [0, 3010]);
  else run(file, ["/S"]);
  const roots = [process.env.ProgramFiles!, process.env.LOCALAPPDATA!].map((r) => join(r, "Topics"));
  const found = roots.map((r) => join(r, "app.exe")).find((p) => existsSync(p));
  if (!found) throw new Failed(`${name}: app.exe is in none of ${roots.join(", ")}`);
  return found;
}

function uninstall(app: string) {
  if (OS === "linux") asRoot(["apt-get", "remove", "-y", "topics"]);
  if (OS !== "windows") return;
  const nsis = join(app, "..", "uninstall.exe");
  if (existsSync(nsis)) run(nsis, ["/S"]);
  else powershell("$p = Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' | Where-Object DisplayName -eq 'Topics'; if ($p) { Start-Process msiexec.exe -ArgumentList '/x', $p.PSChildName, '/qn', '/norestart' -Wait }");
}

function installedVersion(app: string): string {
  try {
    if (OS === "linux") return run("dpkg-query", ["-W", "-f=${Version}", "topics"]).trim();
    if (OS === "macos") return run("defaults", ["read", "/Applications/Topics.app/Contents/Info", "CFBundleShortVersionString"]).trim();
    return powershell(`(Get-Item '${app}').VersionInfo.ProductVersion`).trim().replace(/^(\d+\.\d+\.\d+)\.0$/, "$1");
  } catch {
    // while the installer is writing
    return "";
  }
}

// ── the app ─────────────────────────────────────────────────────────────────

interface App {
  view: Webview | null;
  log: string;
}

let launches = 0;

/** Starts the installed app as a person does; `updates: false` keeps the Mac's own pass off while data is seeded. */
async function launch(app: string, label: string, updates = true): Promise<App> {
  const log = join(logs, `${String(++launches).padStart(2, "0")}-${label}.log`);
  const env: NodeJS.ProcessEnv = { ...process.env, RUST_BACKTRACE: "1" };
  for (const key of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(key)) delete env[key];
  if (!updates) env.TOPICS_AUTO_UPDATE = "0";
  if (OS === "linux") return { view: await linuxWebview(app, env, log), log };
  const out = openSync(log, "w");
  // A Mac person opens the app from the Dock, and the updater relaunches it through `open`: both
  // start it in `/`. The chat daemon's socket is named after that folder, so an old app started
  // from this checkout would leave a daemon the new one never looks for.
  spawn(app, [], { stdio: ["ignore", out, out], detached: OS !== "windows", cwd: OS === "macos" ? "/" : undefined, env }).unref();
  return { view: OS === "windows" ? windowsWebview : null, log };
}

async function get(path: string): Promise<any> {
  const answer = await fetch(`${API}${path}`, { signal: AbortSignal.timeout(15_000) });
  if (!answer.ok) throw new Failed(`GET ${path}: ${answer.status} ${(await answer.text()).slice(0, 300)}`);
  return answer.json();
}

async function post(path: string, body: unknown): Promise<any> {
  const answer = await fetch(`${API}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const text = await answer.text();
  if (!answer.ok) throw new Failed(`POST ${path}: ${answer.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const reportedVersion = async (): Promise<string> => {
  try {
    const body = await get("/api/version");
    return String(body.version ?? body.appVersion ?? JSON.stringify(body));
  } catch {
    return "";
  }
};

/** The app answers through its proxy, with one server alive, of the given program. */
async function serving(program: "bun" | "rust", seconds = 180) {
  await until(`the ${program} server answers through the app`, seconds, async () => {
    if (!servers().some((s) => s.program === program)) return false;
    try {
      return (await fetch(`${API}/api/topics`, { signal: AbortSignal.timeout(3000) })).status === 200;
    } catch {
      return false;
    }
  });
  // A second server would take a moment to die or to show.
  await sleep(5000);
  const alive = servers();
  check(alive.length === 1 && alive[0].program === program, `one server alive and it is ${program} (${listed()})`);
  const page = await fetch(`${API}/`, { signal: AbortSignal.timeout(5000) });
  check(page.status === 200, `the page of the app is served (GET / ${page.status})`);
}

/** The person's own quit: the app ends and takes its server with it. */
async function quit(app: App) {
  if (OS === "macos") run("osascript", ["-e", `tell application id "${IDENTIFIER}" to quit`]);
  else {
    const asked = await until("the page takes the quit", 60, () => app.view!.evaluate(
      // A moment later, so the answer leaves before the process that sends it ends.
      "(setTimeout(() => window.__TAURI_INTERNALS__.invoke('plugin:process|exit', { code: 0 }), 500), 'asked')",
    ));
    check(asked === "asked", "asked the app to quit, from its own page");
  }
  await until(`the app and its server end when asked (left: ${listed()})`, 90, () => servers().length === 0 && !processes().some((p) => APP_PROGRAM.test(p.args)));
  app.view?.close();
  ok("the app quit and left no server");
}

/** The end of a session the person did not ask for: what is left is killed, and said. */
async function end(app: App | null) {
  app?.view?.close();
  killAll();
  await until("no server is left", 30, () => servers().length === 0);
}

// ── data ────────────────────────────────────────────────────────────────────

/** A made-up key, saved before the update and looked for after. In pieces: whole, it reads as a real one. */
const TOKEN = ["sk", "update-trial", "0123456789abcdef"].join("-");
const BOARD = "update-trial";

interface Seeded {
  chats: string[];
  cards: string[];
  halfTurn: string;
}

// ── the chat daemon of the old version ──────────────────────────────────────

const oldDaemon = (p: Proc) => BUN_PROGRAM.test(p.args) && p.args.includes("--ai-bridge-daemon");

/**
 * A session inside the chat daemon of the old version, as a Claude turn running
 * through the update: the daemon may outlive it only while it runs. Windows
 * gets none: its installer closes every program it replaces, daemon included.
 */
async function holdSession(): Promise<number | null> {
  if (OS === "windows") return null;
  const daemon = processes().find(oldDaemon);
  const socket = daemon && /--socket\s+(\S+)/.exec(daemon.args)?.[1];
  if (!socket) return null;
  return new Promise((done, fail) => {
    let said = "";
    const client = createConnection(socket, () => {
      client.write(`${JSON.stringify({ type: "spawn", id: "update-trial", cliPath: "/bin/sleep", args: ["3600"], cwd: "/", env: {}, rid: 1 })}\n`);
    });
    client.setTimeout(15_000, () => fail(new Failed("the chat daemon of the old version did not start a session")));
    client.on("error", fail);
    client.on("data", (chunk) => {
      said += chunk;
      const frame = said.split("\n").slice(0, -1).map((l) => JSON.parse(l)).find((f) => f.id === "update-trial" && (f.type === "spawned" || f.type === "error"));
      if (!frame) return;
      client.destroy();
      if (frame.type === "spawned" && frame.pid) done(frame.pid as number);
      else fail(new Failed(`the chat daemon of the old version refused the session: ${JSON.stringify(frame)}`));
    });
  });
}

const alive = (pid: number) => processes().some((p) => p.pid === pid);

/** Chats, cards, a turn left half way and a saved key, in the database of the running old app. */
async function seed(): Promise<Seeded> {
  const chats: { name: string; sessionKey: string }[] = [];
  for (let i = 1; i <= 12; i++) {
    const answer = await post("/api/topics", { name: `trial chat ${i} · città è perché 漢字` });
    const topic = answer.topic ?? answer;
    check(topic.sessionKey, `created chat ${i} (${topic.sessionKey})`);
    chats.push({ name: topic.name, sessionKey: topic.sessionKey });
  }
  const cards: string[] = [];
  for (let i = 1; i <= 8; i++) {
    const text = `trial card ${i}: ${["renew the certificate", "write the notes", "check the numbers", "call the supplier"][i % 4]} (${i})`;
    await post(`/api/boards/${BOARD}/tasks`, { text, description: `Description of card ${i}, two lines.\nSecond line with "quotes" and èàù.`, kind: "product", allow_duplicate: true });
    cards.push(text);
  }
  const halfTurn = "I was writing the answer when the";
  const db = new Database(DATABASE);
  db.run("PRAGMA busy_timeout = 10000");
  const add = db.prepare("INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const hourAgo = Date.now() - 3600_000;
  db.transaction(() => {
    chats.forEach((chat, c) => {
      for (let m = 0; m < 10; m++) {
        add.run(`trial-${c}-${m}`, chat.sessionKey, m % 2 ? "assistant" : "user", `message ${m} of chat ${c}\n\`\`\`ts\nconst x = ${m};\n\`\`\`\n${"long text ".repeat(m * 20)}`, 0, new Date(hourAgo + c * 1000 + m).toISOString(), m);
      }
    });
    add.run("trial-half-question", chats[0].sessionKey, "user", "a question whose answer never ends", 0, new Date(hourAgo + 60_000).toISOString(), 10);
    add.run("trial-half-answer", chats[0].sessionKey, "assistant", halfTurn, 1, new Date(hourAgo + 61_000).toISOString(), 11);
  })();
  db.close();
  ok("wrote 122 messages, the last answer half way (partial)");

  // The app probes an endpoint before it keeps its key: this run is the endpoint.
  const endpoint = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ object: "list", data: [{ id: "trial-model", object: "model" }] }) });
  try {
    await post("/api/providers/endpoints", { label: "Trial endpoint", baseUrl: `http://127.0.0.1:${endpoint.port}/v1`, auth: "bearer", token: TOKEN });
  } finally {
    endpoint.stop(true);
  }
  ok("saved an endpoint with a key, through the app");
  return { chats: chats.map((c) => c.name), cards, halfTurn };
}

/** Counts and texts of what the person wrote. */
function content(file: string): Record<"topics" | "tasks" | "messages", string[]> {
  const db = new Database(file, { readonly: true });
  db.run("PRAGMA busy_timeout = 10000");
  try {
    const rows = (sql: string) => db.query(sql).all().map((r) => JSON.stringify(r));
    return {
      topics: rows("SELECT id, name, session_key, archived FROM topics ORDER BY id"),
      tasks: rows("SELECT id, project_id, text, description, status, archived FROM tasks ORDER BY id"),
      messages: rows("SELECT id, session_key, role, content, sort_order FROM messages ORDER BY id"),
    };
  } finally {
    db.close();
  }
}

function sameContent(before: ReturnType<typeof content>, after: ReturnType<typeof content>, what: string) {
  for (const table of ["topics", "tasks", "messages"] as const) {
    const now = new Set(after[table]);
    const had = new Set(before[table]);
    const gone = before[table].filter((r) => !now.has(r));
    const new_ = after[table].filter((r) => !had.has(r));
    check(
      before[table].length === after[table].length && gone.length === 0,
      `${what}: ${table} ${before[table].length} → ${after[table].length}, same texts` +
        (gone.length || new_.length ? `\n    missing or changed: ${gone.slice(0, 3).join(" | ").slice(0, 500)}\n    new: ${new_.slice(0, 3).join(" | ").slice(0, 500)}` : ""),
    );
  }
}

/** Every file under the app's data that holds the key. */
function filesWithKey(folder = DATA): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return filesWithKey(path);
    return entry.isFile() && entry.name.endsWith(".json") && statSync(path).size < 1_000_000 && readFileSync(path, "utf8").includes(TOKEN) ? [path] : [];
  });
}

/** What the person reads through the app, not only what is on disk. */
async function readsBack(seeded: Seeded) {
  const answer = await get("/api/topics");
  const names = new Set((Array.isArray(answer) ? answer : Object.values<any>(answer.topics ?? answer)).map((t: any) => t?.name));
  check(seeded.chats.every((n) => names.has(n)), `the app lists all ${seeded.chats.length} chats`);
  const board = JSON.stringify(await get(`/api/boards/${BOARD}/tasks`));
  check(seeded.cards.every((c) => board.includes(JSON.stringify(c).slice(1, -1))), `the app lists all ${seeded.cards.length} cards`);
  const endpoints = await get("/api/providers/endpoints");
  check(endpoints.endpoints?.some((e: any) => e.label === "Trial endpoint" && e.hasToken), "the app says the endpoint still has its key");
  check(filesWithKey().length > 0, `the saved key is on disk (${filesWithKey().map((f) => f.slice(DATA.length + 1)).join(", ")})`);
}

// ── the update ──────────────────────────────────────────────────────────────

/**
 * The update's own button, as a person reaches it: the notice line at the foot
 * of the column opens the box that holds it. Older releases show it on a toast.
 */
const PRESS_UPDATE = `(() => {
  const box = document.querySelector('[data-notice-detail="release"]') ?? document.querySelector('[data-testid="updater-toast"]');
  const button = box && [...box.querySelectorAll('button')].find((b) => b.textContent.trim());
  if (button) {
    const label = button.textContent.trim();
    button.click();
    return label;
  }
  const line = document.querySelector('[data-testid="system-notice"]');
  if (line && line.getAttribute('aria-expanded') !== 'true') line.click();
  return null;
})()`;

/** What the app is saying about the update, on the line or in its box. */
const NOTICE_TEXT = `[...document.querySelectorAll('[data-testid="updater-toast"], [data-notice-detail="release"]')].map((e) => e.textContent).join(' | ')`;

/** Linux and Windows: the person's click. macOS: nothing, the app does it on its own. */
async function press(app: App) {
  if (OS === "macos") return;
  const label = await until("the app says an update is there, with its button", 180, () => app.view!.evaluate(PRESS_UPDATE)).catch(async (error) => {
    note(`what the app answers to updater_check: ${JSON.stringify(await app.view!.evaluate("window.__TAURI_INTERNALS__.invoke('updater_check').then((u) => ({ u }), (e) => ({ error: String(e) }))"))}`);
    note(`what the page shows: ${await app.view!.evaluate("location.href + ' | ' + JSON.stringify(document.body.innerText.slice(0, 1500)) + ' | ' + [...document.querySelectorAll('[data-testid*=notice], [data-testid*=updater]')].map((e) => e.getAttribute('data-testid')).join(',')")}`);
    throw error;
  });
  ok(`pressed "${label}" in the app's own notice`);
}

const shellLog = () => (existsSync(join(APP_CONFIG, "hot-reload.log")) ? readFileSync(join(APP_CONFIG, "hot-reload.log"), "utf8") : "");

/** A package that does not match its signature is downloaded and refused. */
async function refusesTampered(kind: Kind, program: string, from: string) {
  step(`a package with one byte changed is refused (${kind.name})`);
  tamper(true);
  const mark = requests().length;
  const logMark = shellLog().length;
  const app = await launch(program, `${kind.name}-tampered`);
  await serving(engineOf(from));
  await press(app);
  await until("the app downloads the changed package", OS === "macos" ? 180 : 120, () => {
    if (packagesAskedSince(mark).length > 0) return true;
    // Staged with no package asked here: it came from somewhere else, and no later check means anything.
    const around = /auto-update: \S+ on disk/.exec(shellLog().slice(logMark))?.[0];
    if (around) throw new Failed(`the updater went around the mirror: "${around}" with no package asked to it`);
    return false;
  });
  if (OS === "macos") {
    const line = await until("the updater says the package failed", 180, () => /auto-update: staging \S+ failed \(.*\)/.exec(shellLog().slice(logMark))?.[0]);
    check(/signature|verif/i.test(line), `it is the signature that fails: ${line}`);
  } else {
    await sleep(45_000);
    const said = await app.view!.evaluate(NOTICE_TEXT);
    note(`the app says: ${said || "(nothing)"}`);
    // The notice only says that it failed: the command behind the button says why.
    const why = await app.view!.evaluate("window.__TAURI_INTERNALS__.invoke('updater_install').then(() => 'installed', (e) => String(e))");
    check(/signature|verif/i.test(String(why)), `it is the signature that fails: ${why}`);
  }
  check(installedVersion(program) === from, `the installed version is still ${from}`);
  await end(app);
  tamper(false);
}

async function trial(kind: Kind) {
  const installer = installerOf(kind);
  checkManifest(kind);
  rmSync(APP_DATA, { recursive: true, force: true });
  rmSync(APP_CONFIG, { recursive: true, force: true });

  step(`install the published ${basename(installer)} and fill it with data`);
  const program = install(installer);
  const from = installedVersion(program);
  check(from && from !== TARGET, `installed ${from}, the update goes to ${TARGET}`);
  const first = await launch(program, `${kind.name}-seed`, false);
  await serving(engineOf(from));
  const seeded = await seed();
  await readsBack(seeded);
  await quit(first);

  await refusesTampered(kind, program, from);

  step(`${from} updates itself to ${TARGET} (${kind.name})`);
  const mark = requests().length;
  const app = await launch(program, `${kind.name}-update`);
  await serving(engineOf(from));
  check((await reportedVersion()).startsWith(from), `the old app runs and says ${from}`);
  const before = content(DATABASE);
  note(`before: ${before.topics.length} chats, ${before.tasks.length} cards, ${before.messages.length} messages`);
  const old = owned();
  note(`processes of ${from}: ${old.map((p) => `${p.pid} ${p.args.slice(0, 80)}`).join(" | ")}`);
  const session = await holdSession();
  note(session === null ? "no session held in a daemon of the old version" : `a session runs in the daemon of ${from} (pid ${session})`);
  await press(app);
  if (OS === "macos") note("nothing to press: the app stages the update 30 s after start and relaunches after 10 minutes without input");

  // The driver of the old page is let go only once the new app answers: the new app is its child's child.
  await until(`version ${TARGET} is installed`, OS === "macos" ? 300 : 420, () => installedVersion(program) === TARGET);
  await until(`version ${TARGET} is running`, OS === "macos" ? 25 * 60 : 300, async () => (await reportedVersion()).startsWith(TARGET));
  check(packagesAskedSince(mark).some((l) => l.endsWith(" 200")), "the app downloaded the package of the new version from github.com");

  step("1 and 2: the new version, one server");
  await serving(EXPECTED, 300);
  ok(`running: ${await reportedVersion()}`);

  step("5: nothing of the old version is left running");
  // The one thing allowed to stay is the chat daemon, and only while it runs a
  // session. Between two releases on the same engine it stays by design, taken over:
  // from 3.0 it is a program of its own, and the new server finds it on the socket.
  const sameEngine = engineOf(from) === EXPECTED;
  const kept = (p: Proc) => (sameEngine ? oldDaemon(p) || AI_BRIDGE.test(p.args) : session !== null && oldDaemon(p));
  const left = () => {
    const now = new Set(owned().map((p) => p.pid));
    return old.filter((p) => now.has(p.pid) && !kept(p));
  };
  const asked = Date.now();
  await until("the processes of the old version end", 200, () => left().length === 0).catch(() => {});
  const stale = left();
  check(stale.length === 0, `no process of ${from} is alive (after ${Math.round((Date.now() - asked) / 1000)} s)${stale.length ? `: ${stale.map((p) => `${p.pid} ${p.args}`).join(" | ")}` : ""}`);
  if (EXPECTED === "rust") {
    const bun = processes().filter((p) => BUN_PROGRAM.test(p.args) && !kept(p));
    check(bun.length === 0, `no Bun server runs${bun.length ? `: ${bun.map((p) => `${p.pid} ${p.args}`).join(" | ")}` : ""}`);
    if (session !== null) {
      // Past the time an empty daemon is given: this one is not empty.
      await sleep(90_000);
      check(alive(session), "the session started before the update is still running");
      check(processes().some(oldDaemon), "its daemon is still there while it runs");
      process.kill(session, "SIGKILL");
      const over = Date.now();
      await until("the daemon of the old version leaves with its last session", 120, () => !processes().some(oldDaemon));
      ok(`the old daemon left ${Math.round((Date.now() - over) / 1000)} s after its last session`);
    }
  }
  if (sameEngine && old.some((p) => kept(p) && alive(p.pid))) note(`the chat daemon of ${from} is still up, taken over by the new server as designed`);

  step("3: same counts and texts");
  sameContent(before, content(DATABASE), "database");
  await readsBack(seeded);
  const half = new Database(DATABASE, { readonly: true });
  note(`the half turn now: partial=${(half.query("SELECT partial FROM messages WHERE id = 'trial-half-answer'").get() as { partial: number }).partial}`);
  half.close();

  step("4: the copy of the database taken before");
  if (EXPECTED === "rust" && !sameEngine) {
    const copies = readdirSync(join(DATA, "data")).filter((f) => f.startsWith("topics.db.before-rust-"));
    check(copies.length === 1, `one copy kept (${copies.join(", ") || "none"})`);
    const copy = join(work, "copy.db");
    copyFileSync(join(DATA, "data", copies[0]), copy);
    const db = new Database(copy);
    const verdict = (db.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
    db.close();
    check(verdict === "ok", `the copy opens and integrity_check says ${verdict}`);
    sameContent(before, content(copy), "copy");
  } else note(`not applicable: ${from} and ${TARGET} are both on ${EXPECTED}, and the copy is for the change of engine`);

  step("6: stop and start again");
  // The updater started this process, not the trial: on Linux nothing drives its page.
  if (OS === "linux") await end(app);
  else await quit(app);
  const again = await launch(program, `${kind.name}-second-start`);
  await serving(EXPECTED);
  if (EXPECTED === "rust") check(!processes().some((p) => BUN_PROGRAM.test(p.args)), "the second start finds nothing of the old server");
  check((await reportedVersion()).startsWith(TARGET), `the second start says ${TARGET}`);
  sameContent(before, content(DATABASE), "database after the second start");
  await readsBack(seeded);
  await quit(again);
  uninstall(program);
}

/** Who listens where, and what the installer left on disk. */
function systemState(): string {
  const tried = (command: string, args: string[]) => spawnSync(command, args, { encoding: "utf8" }).stdout ?? "";
  if (OS === "windows") {
    const ports = tried("netstat.exe", ["-ano", "-p", "TCP"]).split("\n").filter((l) => l.includes("LISTENING") && l.includes("127.0.0.1"));
    const ask = (script: string) => tried("powershell.exe", ["-NoProfile", "-Command", script]);
    const files = ask("Get-ChildItem 'C:\\Program Files\\Topics', \"$env:LOCALAPPDATA\\Topics\" -Filter *.exe -ErrorAction SilentlyContinue | ForEach-Object { '{0} {1} written {2:o}' -f $_.FullName, $_.VersionInfo.ProductVersion, $_.LastWriteTimeUtc }");
    const installer = ask("Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = 'MsiInstaller' } -MaxEvents 25 | ForEach-Object { '{0:o} {1} {2}' -f $_.TimeCreated.ToUniversalTime(), $_.Id, ($_.Message -replace '\\s+', ' ') }");
    return `${ports.join("\n")}\n${files}\n${installer}`;
  }
  return tried("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"]);
}

/** What says why, printed where the run is read. */
async function evidence(kind: string) {
  console.log(`\n--- ${kind}: the app says version "${await reportedVersion()}"`);
  console.log(`--- servers alive: ${listed()}`);
  console.log(owned().map((p) => `${p.pid} ${p.args}`).join("\n"));
  console.log(`\n--- listening and installed\n${systemState()}`);
  if (OS === "windows") console.log(`\n--- the page\n${await windowsWebviewState()}`);
  console.log(`\n--- asked to the mirror\n${requests()}`);
  if (OS === "macos") console.log(`--- github.com resolves to: ${resolvedGithub()}`);
  console.log(`\n--- the shell's log\n${shellLog().split("\n").slice(-30).join("\n")}`);
  for (const file of readdirSync(logs).filter((f) => f.includes(`-${kind}-`)).sort().slice(-2)) {
    console.log(`\n--- ${file} (the last lines that are not requests)`);
    console.log(readFileSync(join(logs, file), "utf8").split("\n").filter((l) => !l.includes("[HTTP]")).slice(-40).join("\n"));
  }
}

function keepShellLog() {
  if (shellLog()) appendFileSync(join(logs, "shell-hot-reload.log"), shellLog());
  writeFileSync(join(logs, "requests.log"), requests());
}

const failures: string[] = [];
const why = (error: unknown) => (error instanceof Failed ? error.message : `${error}\n${(error as Error).stack}`);
try {
  check(servers().length === 0, "no Topics server runs on this machine before the trial");
  if (OS === "windows") openWindowsInspectorPort();
  await redirectGithub();
  // Each installer is its own trial: one that fails does not hide the other.
  for (const kind of KINDS) {
    try {
      await trial(kind);
    } catch (error) {
      console.error(`\nFAIL update-trial on ${OS} ${process.arch}, ${kind.name}: ${why(error)}`);
      failures.push(`${kind.name}: ${why(error).split("\n")[0]}`);
      await evidence(kind.name);
      tamper(false);
      killAll();
      if (OS === "windows") uninstall(join(process.env.ProgramFiles!, "Topics", "app.exe"));
      await sleep(10_000);
    }
  }
} catch (error) {
  console.error(`\nFAIL update-trial on ${OS} ${process.arch}: ${why(error)}`);
  failures.push(why(error).split("\n")[0]);
} finally {
  keepShellLog();
  killAll();
  restoreGithub();
}
console.log(failures.length ? `\nFAIL update-trial on ${OS} ${process.arch}:\n  ${failures.join("\n  ")}` : `\nPASS update-trial on ${OS} ${process.arch}: ${TARGET} (${EXPECTED})`);
process.exit(failures.length ? 1 : 0);
