/**
 * A COPY OF THE PRODUCTION DB, STARTED ELSEWHERE, MUST NOT ACT.
 *
 * Why: the dry run F0.2 started a real copy of the production DB on another
 * machine. At boot the copy resumed the turns it found cut and called the AI
 * provider: 13 attempts the first time, 32 connections the second. The fix is
 * a TOPICS_QUIET=1 switch (nothing reaches outside) plus resuming cut turns
 * only on the primary that holds the lease.
 *
 * The test boots the real `server.ts` on a seeded DB (a topic with a user row
 * and an assistant row cut by a restart) and watches what leaves the process:
 * a recording forward proxy (HTTP(S)_PROXY) sees every outbound request, and
 * stub binaries on PATH (claude, codex, gh, ...) log every invocation.
 *
 * The seed also configures what the boot gates act on, or they would have
 * nothing to do and the test could not tell a gate from an idle server: a
 * board with auto-dispatch on holding a MIRROR card (`node-run:`) and a normal
 * card in todo plus a backlog card whose wake time has passed (the scheduler
 * releases it, on the primary only), a licence with remote access plus a relay URL, and a paired
 * node with a token at a non-loopback address. The relay speaks WebSocket,
 * which Bun opens without the proxy variables, so the relay URL points at a
 * second local recorder. In quiet mode the first delay of the boot timers is
 * shortened (`TOPICS_TEST_BOOT_TIMER_MS`) so minute-long timers fire inside
 * the watch window.
 *
 *   a) quiet                      -> nothing outside, DB and cards untouched
 *   b) not quiet, broken lease    -> not primary: no provider call, no CLI run
 *   c) CONTROL, no quiet, no lease -> today's behaviour: the turn IS resumed
 *      (without a red-able control a) and b) would prove nothing)
 *   d) CONTROL for the cleanups, no quiet -> what a) keeps IS removed
 *
 * Some cleanups act outside the data dir, on paths the copied DB names: a copy
 * on the same machine as the real primary shares them. a) and d) each plant, on
 * real folders and a real repo:
 *   - a worktree of the board repo under the Topics worktree root, registered two
 *     days ago, clean and already on main, no card (the GC reaps it);
 *   - `app_settings.worktree_root` pointing at a root of their own (outside /tmp,
 *     which the setting refuses) holding registered `_scratch/land` and
 *     `_scratch/node-checks` checkouts (the boot sweeps remove them);
 *   - a delivery ref of a card closed 200 days ago and a land-carry ref dated a
 *     year ago in the board repo (the landing audit's broom drops them);
 *   - an offload root on the local machine row with a round idle for two days
 *     (the offload orphan sweep removes it).
 *
 * Limits (declared): raw sockets, direct WebSockets and any client that ignores
 * the proxy variables are not seen; Node's own `https` does not honour them
 * by default, so a Node-based CLI is covered only by its stub on PATH.
 *
 * @covers MACHINE-27
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PROJECT_ROOT, freePort, spawnedServerHostEnv, testTmpDir } from "./helpers";
import { slackMs } from "../helpers/time-slack";
import { gitEnv } from "../setup/bun-test-preload";
import { RESTART_INTERRUPTED_MARKER } from "../../server/lib/boot-partial-sweep";
import { BOOT_TIMER_ENV } from "../../server/lib/boot-timer-delay";
import { projectIdForPath } from "../../shared/board-base";
import { generateKeyPairSync, sign } from "node:crypto";

const ROOT = testTmpDir("quiet-copy-boot");
const BIN = path.join(ROOT, "bin");
const STUB_LOG = path.join(ROOT, "stubs.log");
const SEED_DATA = path.join(ROOT, "seed-data");
const STUBS = ["claude", "codex", "gh", "cloudflared", "ssh", "litestream", "tailscale", "curl", "jcode"];
const PROVIDER_HOSTS = ["anthropic.com", "openai.com", "160.79.104.10"];
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[?::1\]?)(:\d+)?$/;
const BOARD_REPO = path.join(ROOT, "board-repo");
const NODE_ID = "quiet-copy-node";
const NODE_URL = "http://10.255.255.1:3333";
const MIRROR_KEY = "node-run:quiet-copy-mirror";
// The quiet scenario caps every first boot-timer delay at 2 s and watches 13 s: the timers fire inside it.
const QUIET_TIMER_MS = 2_000;
const QUIET_WATCH_MS = 13_000;
const issuer = generateKeyPairSync("ed25519");
const issuerKey = (issuer.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const cards = { mirror: "", normal: "", waking: "", triage: "" };
let projectRowId = "";
const WORKTREE_ROOT = path.join(ROOT, "topics-home", "worktrees");
// The worktree_root setting refuses temp areas, and ROOT is under /tmp: these roots live in node_modules/.cache, removed in afterAll.
const SETTING_ROOTS = path.join(PROJECT_ROOT, "node_modules", ".cache", "quiet-copy-boot");
let doneCardId = "";
let carryCommit = "";
const relayHits: string[] = [];
let relayRecorder: ReturnType<typeof Bun.serve> | null = null;
// Plain-http stand-in for the Anthropic API (ANTHROPIC_BASE_URL, honoured by the SDK): method and path stay visible.
const modelHits: string[] = [];
let modelRecorder: ReturnType<typeof Bun.serve> | null = null;
const MODEL_WRITE = /^POST \/v1\/(messages|chat\/completions|responses)\b/;

const hits: string[] = [];
let recorder: ReturnType<typeof Bun.serve> | null = null;
let recorderPort = 0;
const children: Array<ReturnType<typeof Bun.spawn>> = [];
let sessionKey = "";

function hostOf(entry: string): string {
  const target = entry.split(" ").slice(1).join(" ");
  try { return new URL(target.includes("://") ? target : `http://${target}`).host; } catch { return target; }
}
const outbound = () => hits.filter((h) => !LOOPBACK.test(hostOf(h)));
const stubCalls = () => (fs.existsSync(STUB_LOG) ? fs.readFileSync(STUB_LOG, "utf8").split("\n").filter(Boolean) : []);
const realStubCalls = () => stubCalls().filter((l) => !/ (--version|-v)$/.test(l) && !/^\S+ (--version|-v)$/.test(l));

function childEnv(dataDir: string, port: number, extra: Record<string, string>): Record<string, string> {
  const home = path.join(ROOT, "home");
  const proxy = `http://127.0.0.1:${recorderPort}`;
  // TMPDIR too: the resumed turn of the control writes its MCP config under tmpdir(), never the real /tmp.
  const dirs = [home, path.join(ROOT, "app-data"), path.join(ROOT, "topics-home"), path.join(ROOT, "public"), path.join(ROOT, "tmp")];
  for (const d of dirs) fs.mkdirSync(d, { recursive: true });
  return {
    // First: the TMPDIR below is narrower than the one it brings.
    ...spawnedServerHostEnv(),
    PATH: `${BIN}:${process.env.PATH ?? ""}`,
    NO_TLS: "1", BUN_PORT: String(port), PORT: String(port),
    DATA_DIR: dataDir, TOPICS_DATA_DIR: dataDir,
    HOME: home, APP_DATA_DIR: dirs[1]!, TOPICS_HOME: dirs[2]!, TOPICS_PUBLIC_DIR: dirs[3]!, TMPDIR: dirs[4]!,
    TOPICS_BROWSER_SWEEP: "0", TOPICS_DISABLE_PTY_BRIDGE: "1",
    TOPICS_PTY_SOCKET: path.join(ROOT, "pty.sock"),
    TOPICS_AI_BRIDGE: "0", TOPICS_AI_BRIDGE_SOCKET: path.join(ROOT, "ai.sock"),
    // The licence below verifies against this key; the relay URL is the second recorder.
    TOPICS_LICENSE_PUBKEYS: `quiet-test:${issuerKey}`,
    TOPICS_RELAY_URL: `http://127.0.0.1:${relayRecorder?.port}`,
    HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy,
    NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1",
    ...extra,
  };
}

interface Boot { child: ReturnType<typeof Bun.spawn>; port: number; log: () => string }

async function boot(dataDir: string, extra: Record<string, string>): Promise<Boot> {
  const port = freePort();
  const child = Bun.spawn(["bun", "run", "server.ts"], {
    cwd: PROJECT_ROOT, env: childEnv(dataDir, port, extra), stdout: "pipe", stderr: "pipe",
  });
  children.push(child);
  let out = "";
  for (const s of [child.stdout, child.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => { for await (const c of s) out += new TextDecoder().decode(c); })();
  }
  // 120 s: a loaded CI runner needed over 60 s to answer (flaked on the pull request of card 1559e9fe).
  for (let i = 0; i < 2400; i++) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${out.slice(-3000)}`);
    try { if ((await fetch(`http://127.0.0.1:${port}/api/system/status`)).ok) return { child, port, log: () => out }; } catch { /* not yet */ }
    await Bun.sleep(50);
  }
  throw new Error(`server never answered on ${port}:\n${out.slice(-3000)}`);
}

async function stop(b: Boot): Promise<void> {
  b.child.kill("SIGTERM");
  const t = setTimeout(() => b.child.kill("SIGKILL"), 20_000);
  await b.child.exited;
  clearTimeout(t);
}

function dbFile(dir: string): string {
  const f = fs.readdirSync(dir).find((n) => n.endsWith(".db"));
  if (!f) throw new Error(`no .db in ${dir}: ${fs.readdirSync(dir).join(",")}`);
  return path.join(dir, f);
}
function countMessages(dir: string): number {
  const db = new Database(dbFile(dir), { readonly: true });
  try { return (db.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n; } finally { db.close(); }
}
/** The seeded cards (id, status, claimed topic) and the number of card comments. */
function boardState(dir: string) {
  const db = new Database(dbFile(dir), { readonly: true });
  try {
    const rows = db.query("SELECT id, status, assigned_topic_id AS topic FROM tasks WHERE id IN (?, ?, ?, ?) ORDER BY id").all(cards.mirror, cards.normal, cards.waking, cards.triage);
    const comments = (db.query("SELECT COUNT(*) AS n FROM task_comments").get() as { n: number }).n;
    return { cards: rows, comments };
  } finally { db.close(); }
}

/** A fresh copy of the seeded DB folder, one per scenario; `sql` adjusts the copy before boot. */
function copySeed(name: string, sql?: string): string {
  const dir = path.join(ROOT, `copy-${name}`);
  fs.cpSync(SEED_DATA, dir, { recursive: true });
  if (sql) { const db = new Database(dbFile(dir)); try { db.run(sql); } finally { db.close(); } }
  return dir;
}

function git(args: string[], extraEnv: Record<string, string> = {}): string {
  const r = Bun.spawnSync(["git", ...args], { cwd: BOARD_REPO, env: { ...gitEnv(), ...extraEnv }, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}
const DELIVERY_REF = () => `refs/consegne/${doneCardId}`;
const CARRY_REF = "refs/topics/land-carry/quiet-copy-1";
const refExists = (ref: string) => Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", ref], { cwd: BOARD_REPO, env: gitEnv(), stdout: "pipe", stderr: "pipe" }).exitCode === 0;

/** What a cleanup outside the data dir would remove, planted for one scenario on real folders and the real board repo. */
interface Outside { worktreeId: string; worktreePath: string; scratch: string[]; offloadRound: string }

function plantOutside(dir: string, name: string): Outside {
  const old = new Date(Date.now() - 2 * 24 * 3600_000);
  // The stale worktree, under the default root (still Topics' own after the setting below moves the current root).
  const wtName = `stale-${name}`;
  const worktreePath = path.join(WORKTREE_ROOT, "board-repo", wtName);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(["worktree", "add", "-q", "-b", wtName, worktreePath, "main"]);
  const worktreeId = `wt-${wtName}`;
  // The setting's root, with one registered checkout per scratch kind the boot sweeps.
  const settingRoot = path.join(SETTING_ROOTS, name);
  const scratch = ["land", "node-checks"].map((kind) => path.join(settingRoot, "_scratch", kind, `${kind}-${name}`));
  for (const s of scratch) { fs.mkdirSync(path.dirname(s), { recursive: true }); git(["worktree", "add", "-q", "--detach", s, "main"]); }
  // The refs the landing audit's broom drops: planted again per scenario, the board repo is shared.
  git(["update-ref", DELIVERY_REF(), "main"]);
  git(["update-ref", CARRY_REF, carryCommit]);
  // An offload round idle for two days.
  const offloadRoot = path.join(ROOT, `offload-${name}`);
  const offloadRound = path.join(offloadRoot, "board-repo_abcdef12");
  fs.mkdirSync(offloadRound, { recursive: true });
  fs.writeFileSync(path.join(offloadRound, "job.log"), "round\n");
  for (const f of [path.join(offloadRound, "job.log"), offloadRound]) fs.utimesSync(f, old, old);

  const db = new Database(dbFile(dir));
  try {
    db.run("INSERT INTO worktrees (id, project_id, name, branch_name, base_ref, mode, abs_path, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'main', 'branch', ?, 'ready', ?, ?)", [worktreeId, projectRowId, wtName, wtName, worktreePath, old.toISOString(), old.toISOString()]);
    db.run("UPDATE app_settings SET worktree_root = ?", [settingRoot]);
    const local = db.run("UPDATE machines SET offload_root = ?, offload_orphan_after_min = 60 WHERE hostname = ?", [offloadRoot, os.hostname()]);
    if (local.changes !== 1) throw new Error(`no local machine row for ${os.hostname()} in the seed`);
  } finally { db.close(); }
  return { worktreeId, worktreePath, scratch, offloadRound };
}

/** The state of what `plantOutside` planted. */
function outsideState(dir: string, o: Outside) {
  const db = new Database(dbFile(dir), { readonly: true });
  let row: unknown;
  try { row = db.query("SELECT * FROM worktrees WHERE id = ?").get(o.worktreeId) ?? null; } finally { db.close(); }
  const registered = git(["worktree", "list", "--porcelain"]);
  return {
    worktreeRow: row,
    worktreeFolder: fs.existsSync(o.worktreePath),
    scratch: o.scratch.map((s) => ({ folder: fs.existsSync(s), registered: registered.includes(`worktree ${s}\n`) || registered.endsWith(`worktree ${s}`) })),
    deliveryRef: refExists(DELIVERY_REF()),
    carryRef: refExists(CARRY_REF),
    offloadRound: fs.existsSync(o.offloadRound),
  };
}

/** Boot a scenario, let the post-listen resume chain run, stop, return what it saw. */
async function scenario(name: string, extra: Record<string, string>, opts: { watchMs?: number; sql?: string; outside?: boolean } = {}) {
  const dir = copySeed(name, opts.sql);
  const planted = opts.outside ? plantOutside(dir, name) : null;
  const outsideBefore = planted ? outsideState(dir, planted) : null;
  const before = countMessages(dir);
  const boardBefore = boardState(dir);
  hits.length = 0;
  relayHits.length = 0;
  modelHits.length = 0;
  fs.writeFileSync(STUB_LOG, "");
  const b = await boot(dir, extra);
  await Bun.sleep(opts.watchMs ?? 10_000);
  await stop(b);
  const report = {
    outbound: outbound(), relay: [...relayHits], model: [...modelHits], stubs: realStubCalls(), before, after: countMessages(dir),
    boardBefore, boardAfter: boardState(dir), log: b.log(),
    outside: planted ? { before: outsideBefore!, after: outsideState(dir, planted) } : null,
  };
  console.log(`[${name}] outbound=${JSON.stringify(report.outbound)} relay=${JSON.stringify(report.relay)} model=${JSON.stringify(report.model)} stubs=${JSON.stringify(report.stubs)} rows ${before}->${report.after} board ${JSON.stringify(boardBefore)}->${JSON.stringify(report.boardAfter)} outside ${JSON.stringify(report.outside ? { ...report.outside.after, worktreeRow: report.outside.after.worktreeRow !== null } : null)}`);
  return report;
}

/** A loopback server that logs `METHOD /path` of every request and refuses it. */
function pathRecorder(into: string[]): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) { into.push(`${req.method} ${new URL(req.url).pathname}`); return new Response("blocked by test recorder", { status: 502 }); },
  });
}

/** An `Etc/GMT` zone where the local hour is now about noon: the daily check (07:00) and the triage slots (07, 19) are open. */
function noonZone(now = new Date()): string {
  let offset = (12 - now.getUTCHours() + 24) % 24;
  if (offset > 14) offset -= 24;
  return offset === 0 ? "Etc/GMT" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
}

async function api(port: number, method: string, route: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${await res.text()}`);
  return (await res.json()) as Record<string, unknown>;
}

/** A licence with remote access for this installation, signed by the test issuer (same shape as the real one). */
function licenseFor(installationId: string): string {
  const load = Buffer.from(JSON.stringify({ v: 1, iid: installationId, plan: "team", seats: 3, exp: 4_000_000_000_000 }), "utf8").toString("base64url");
  return `${load}.${sign(null, Buffer.from(load, "ascii"), issuer.privateKey).toString("base64url")}`;
}

function gitInit(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), "board of the quiet copy\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "seed"]]) {
    const r = Bun.spawnSync(["git", ...args], { cwd: dir, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  }
}
const tail = (r: { log: string }) => r.log.split("\n").slice(-60).join("\n");

beforeAll(async () => {
  fs.mkdirSync(BIN, { recursive: true });
  for (const name of STUBS) {
    const file = path.join(BIN, name);
    fs.writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> "${STUB_LOG}"\ncase "$1" in --version|-v) echo "${name} 0.0.0-stub"; exit 0;; esac\nexit 1\n`);
    fs.chmodSync(file, 0o755);
  }
  recorder = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) { hits.push(`${req.method} ${req.url}`); return new Response("blocked by test recorder", { status: 502 }); },
  });
  recorderPort = recorder.port as number;
  relayRecorder = pathRecorder(relayHits);
  modelRecorder = pathRecorder(modelHits);

  // Sanity: does Bun's fetch honour the proxy variables? If not, the whole
  // test is blind, so it fails here rather than passing for the wrong reason.
  hits.length = 0;
  const probe = Bun.spawn(["bun", "-e", "try { await fetch('http://probe.invalid/x') } catch {}"], {
    env: { PATH: process.env.PATH ?? "", HTTP_PROXY: `http://127.0.0.1:${recorderPort}`, http_proxy: `http://127.0.0.1:${recorderPort}` },
    stdout: "pipe", stderr: "pipe",
  });
  await probe.exited;
  if (!hits.some((h) => h.includes("probe.invalid"))) throw new Error("Bun does not route fetch through HTTP_PROXY: the recorder would see nothing");
  hits.length = 0;

  // The same check over https, which is most real traffic: the proxy receives
  // a CONNECT request, which the recorder has to see as well.
  const probeHttps = Bun.spawn(["bun", "-e", "fetch('https://probe.invalid/x').catch(() => {})"], {
    env: { PATH: process.env.PATH ?? "", HTTPS_PROXY: `http://127.0.0.1:${recorderPort}`, https_proxy: `http://127.0.0.1:${recorderPort}` },
    stdout: "pipe", stderr: "pipe",
  });
  await probeHttps.exited;
  if (!hits.some((h) => h.startsWith("CONNECT ") && h.includes("probe.invalid:443"))) {
    throw new Error(`the recorder did not see the https CONNECT; saw ${JSON.stringify(hits)}`);
  }
  hits.length = 0;

  // Seed: boot once quiet, create a topic, a project board with three cards and auto-dispatch on,
  // stop, then plant a turn cut by a restart, the mirror key, a paired node and the licence.
  fs.mkdirSync(SEED_DATA, { recursive: true });
  gitInit(BOARD_REPO);
  // A land-carry photo is a commit: its committer date is what the broom ages (14 days).
  const yearAgo = new Date(Date.now() - 365 * 24 * 3600_000).toISOString();
  carryCommit = git(["-c", "user.email=t@t", "-c", "user.name=t", "commit-tree", "main^{tree}", "-p", "main", "-m", "carry"], { GIT_COMMITTER_DATE: yearAgo, GIT_AUTHOR_DATE: yearAgo });
  const b = await boot(SEED_DATA, { TOPICS_QUIET: "1" });
  sessionKey = String((await api(b.port, "POST", "/api/topics", { name: "Copia quieta" })).sessionKey);
  const project = await api(b.port, "POST", "/api/projects", { name: "quiet-board", path: BOARD_REPO });
  const boardId = projectIdForPath(String(project.path));
  projectRowId = String(project.id);
  cards.mirror = String((await api(b.port, "POST", `/api/boards/${boardId}/tasks`, { text: "card mirrored from the primary", status: "todo", kind: "product" })).id);
  cards.normal = String((await api(b.port, "POST", `/api/boards/${boardId}/tasks`, { text: "card of this board", status: "todo", kind: "product" })).id);
  cards.waking = String((await api(b.port, "POST", `/api/boards/${boardId}/tasks`, { text: "card that wakes up", status: "backlog", kind: "product" })).id);
  cards.triage = String((await api(b.port, "POST", `/api/boards/${boardId}/tasks`, { text: "backlog card to sort", status: "backlog", kind: "product" })).id);
  doneCardId = String((await api(b.port, "POST", `/api/boards/${boardId}/tasks`, { text: "card delivered long ago", status: "backlog", kind: "product" })).id);
  await api(b.port, "PATCH", `/api/boards/${boardId}/settings`, { backlogTriage: true });
  await api(b.port, "PATCH", "/api/all-boards/settings", { autoDispatch: true });
  await stop(b);

  const installationIdFile = [path.join(SEED_DATA, ".topics-secrets", "installation-id"), path.join(SEED_DATA, "installation-id")].find((f) => fs.existsSync(f));
  if (!installationIdFile) throw new Error("the seed boot wrote no installation-id");
  fs.writeFileSync(path.join(SEED_DATA, "license-token"), licenseFor(fs.readFileSync(installationIdFile, "utf8").trim()) + "\n");
  fs.mkdirSync(path.join(SEED_DATA, "nodes"), { recursive: true });
  fs.writeFileSync(path.join(SEED_DATA, "nodes", `${NODE_ID}.token`), "quiet-copy-node-token-0123456789\n", { mode: 0o600 });

  const db = new Database(dbFile(SEED_DATA));
  const now = new Date().toISOString();
  db.run("UPDATE tasks SET claude_task_id = ? WHERE id = ?", [MIRROR_KEY, cards.mirror]);
  db.run("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?", [new Date(Date.now() - 200 * 24 * 3600_000).toISOString(), doneCardId]);
  db.run("UPDATE tasks SET wake_at = ? WHERE id = ?", [new Date(Date.now() - 60_000).toISOString(), cards.waking]);
  db.run("INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, last_heartbeat_at, last_seen_at, acknowledged_warnings, base_url, created_at, updated_at) VALUES (?, 'quiet node', 'quiet-node.lan', '', '', '0.0.0', 'online', ?, ?, NULL, ?, ?, ?)", [NODE_ID, now, now, NODE_URL, now, now]);
  const at = (ago: number) => new Date(Date.now() - ago).toISOString();
  const blocks = JSON.stringify([
    { kind: "tool", toolCall: { id: "t-success", name: "bash", args: { command: "make" }, status: "success" } },
    { kind: "error", text: RESTART_INTERRUPTED_MARKER },
  ]);
  db.run("INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order, parent_id, branch_index, end_reason) VALUES ('u0', ?, 'user', 'costruisci il livello', NULL, 0, ?, 0, NULL, 0, NULL)", [sessionKey, at(20 * 60_000)]);
  db.run("INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order, parent_id, branch_index, end_reason) VALUES ('a0', ?, 'assistant', '', ?, 0, ?, 1, 'u0', 0, 'cut-by-restart')", [sessionKey, blocks, at(60_000)]);
  db.close();
}, 120_000);

afterAll(async () => {
  fs.rmSync(SETTING_ROOTS, { recursive: true, force: true });
  for (const c of children) if (c.exitCode === null) { c.kill("SIGKILL"); await c.exited; }
  recorder?.stop(true);
  relayRecorder?.stop(true);
  modelRecorder?.stop(true);
});

/**
 * The Trash of a started server, by the road a Linux desktop has it: `$XDG_DATA_HOME/Trash` exists. Without it
 * (a CI runner) the folder goes to Topics' own instead, which is e). macOS always has its own.
 */
function linuxTrash(name: string, present: boolean): { env: Record<string, string>; files: string } {
  const data = path.join(ROOT, `xdg-${name}`);
  fs.mkdirSync(present ? path.join(data, "Trash") : data, { recursive: true });
  return { env: { XDG_DATA_HOME: data }, files: path.join(data, "Trash", "files") };
}
const REMOVE_SQL = "UPDATE app_settings SET auto_dispatch = 0, worktree_gc_mode = 'remove'";

describe("a started copy of the production DB", () => {
  test("c) CONTROL: without quiet and without lease the cut turn is resumed", async () => {
    const r = await scenario("control", {});
    const resumed = r.stubs.length > 0 || r.after > r.before || r.outbound.some((h) => PROVIDER_HOSTS.some((p) => h.includes(p)));
    if (!resumed) console.log(tail(r));
    expect(resumed).toBe(true);
  }, slackMs(90_000));

  test("a) TOPICS_QUIET=1: nothing goes out, the DB and the cards are untouched", async () => {
    const r = await scenario("quiet", { TOPICS_QUIET: "1", [BOOT_TIMER_ENV]: String(QUIET_TIMER_MS), ...linuxTrash("quiet", true).env }, {
      // The same mode and Trash as d): only quiet may be what keeps the folder.
      watchMs: QUIET_WATCH_MS, outside: true, sql: "UPDATE app_settings SET worktree_gc_mode = 'remove'",
    });
    const quietLines = r.log.split("\n").filter((l) => l.includes("[quiet] "));
    if (r.outbound.length || r.relay.length || r.stubs.length || r.after !== r.before || !quietLines.length) console.log(tail(r));
    expect(quietLines.length).toBeGreaterThan(0);
    expect(r.outbound).toEqual([]);
    expect(r.relay).toEqual([]);
    expect(r.stubs).toEqual([]);
    expect(r.after).toBe(r.before);
    expect(r.boardAfter).toEqual(r.boardBefore);
    // Every cleanup outside the data dir is due inside the window (boot sweeps at once, the others at 2 s).
    const o = r.outside!;
    expect(o.before.scratch).toEqual([{ folder: true, registered: true }, { folder: true, registered: true }]);
    expect(o.after.worktreeFolder).toBe(true);
    expect(o.after.worktreeRow).toEqual(o.before.worktreeRow);
    expect(o.after.scratch).toEqual(o.before.scratch);
    expect(o.after.deliveryRef).toBe(true);
    expect(o.after.carryRef).toBe(true);
    expect(o.after.offloadRound).toBe(true);
  }, slackMs(90_000));

  test("d) CONTROL: without quiet the same cleanups remove what a) keeps", async () => {
    // Auto-dispatch off keeps d about the GC: the dispatcher would otherwise start the seeded cards.
    const trash = linuxTrash("gc-control", true);
    const r = await scenario("gc-control", { [BOOT_TIMER_ENV]: String(QUIET_TIMER_MS), ...trash.env }, { watchMs: QUIET_WATCH_MS, outside: true, sql: REMOVE_SQL });
    const o = r.outside!;
    expect(o.before.worktreeRow).not.toBeNull();
    expect(o.before.deliveryRef && o.before.carryRef && o.before.offloadRound).toBe(true);
    if (o.after.worktreeFolder) console.log(r.log.split("\n").filter((l) => /\[(worktree-gc|process-cwds)/.test(l)).join("\n"));
    expect(o.after.worktreeFolder).toBe(false);
    expect(o.after.worktreeRow).toBeNull();
    if (process.platform === "linux") expect(fs.readdirSync(trash.files)).toHaveLength(1);
    expect(o.after.scratch).toEqual([{ folder: false, registered: false }, { folder: false, registered: false }]);
    expect(o.after.deliveryRef).toBe(false);
    expect(o.after.carryRef).toBe(false);
    expect(o.after.offloadRound).toBe(false);
  }, slackMs(90_000));

  test.skipIf(process.platform !== "linux")("e) the same without a Trash: the folder is in Topics' own, with its card", async () => {
    const r = await scenario("gc-no-trash", { [BOOT_TIMER_ENV]: String(QUIET_TIMER_MS), ...linuxTrash("gc-no-trash", false).env }, { watchMs: QUIET_WATCH_MS, outside: true, sql: REMOVE_SQL });
    const o = r.outside!;
    expect(o.after.worktreeFolder).toBe(false);
    expect(o.after.worktreeRow).toBeNull();
    const own = path.join(ROOT, "topics-home", "removed-folders");
    const entries = fs.readdirSync(own);
    expect(entries).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(own, entries[0]!, "entry.json"), "utf8"))).toMatchObject({ repo: expect.stringContaining("board-repo"), branch: (o.before.worktreeRow as { branch_name: string }).branch_name });
  }, slackMs(90_000));

  test("b) not quiet, lease configured but broken: not primary, no provider call", async () => {
    // A secondary rightly works the mirror cards its primary sends: auto-dispatch off keeps b about the resume alone.
    // A (fake) API key routed to the model recorder, the boot timers shortened and the local hour at noon make the
    // paid readings (daily self-check, backlog triage) due inside the window, as they would be on a real secondary.
    const r = await scenario("broken-lease", {
      TOPICS_PRIMARY_LEASE_BUCKET: "no-such-bucket", [BOOT_TIMER_ENV]: String(QUIET_TIMER_MS),
      ANTHROPIC_API_KEY: "sk-ant-quiet-copy-test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelRecorder?.port}`,
    }, { watchMs: QUIET_WATCH_MS, sql: `UPDATE app_settings SET auto_dispatch = 0, time_zone = '${noonZone()}'` });
    // Allowed on a secondary: the provider snapshot warm-up (GET /v1/models, read-only, keeps a switch to primary
    // fast). It is the one Anthropic call that ignores ANTHROPIC_BASE_URL (claude.ts diagnose/listModels), so it shows
    // only as this CONNECT; every SDK write goes to the model recorder above, where method and path are asserted.
    const provider = r.outbound.filter((h) => PROVIDER_HOSTS.some((p) => h.includes(p)) && h !== "CONNECT api.anthropic.com:443");
    const cli = r.stubs.filter((l) => /^(claude|codex) /.test(l));
    const modelWrites = r.model.filter((h) => MODEL_WRITE.test(h));
    if (provider.length || cli.length || modelWrites.length || r.after !== r.before) console.log(tail(r));
    expect(modelWrites).toEqual([]);
    expect(provider).toEqual([]);
    expect(cli).toEqual([]);
    expect(r.after).toBe(r.before);
  }, slackMs(90_000));
});
