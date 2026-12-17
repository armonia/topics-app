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
 *   d) CONTROL for the worktree GC, no quiet -> the stale worktree a) keeps IS removed
 *
 * The worktree GC acts on folders the DB names, outside the data dir: a copy on
 * the same machine as the real primary shares them. a) and d) each plant a real
 * worktree of the board repo under the Topics worktree root, registered two days
 * ago, clean and already on main (no card: the GC reaps it on its first pass).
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
import * as path from "node:path";
import { PROJECT_ROOT, freePort, spawnedServerHostEnv, testTmpDir } from "./helpers";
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
    ...spawnedServerHostEnv(),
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
  for (let i = 0; i < 1200; i++) {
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

/**
 * A real worktree of the board repo for this scenario, registered in its DB copy two days ago:
 * clean, branch on main's commit, no card. Returns its id and folder.
 */
function plantStaleWorktree(dir: string, name: string): { id: string; absPath: string } {
  const wtName = `stale-${name}`;
  const absPath = path.join(WORKTREE_ROOT, "board-repo", wtName);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const r = Bun.spawnSync(["git", "worktree", "add", "-q", "-b", wtName, absPath, "main"], { cwd: BOARD_REPO, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git worktree add: ${r.stderr.toString()}`);
  const id = `wt-${wtName}`;
  const old = new Date(Date.now() - 2 * 24 * 3600_000).toISOString();
  const db = new Database(dbFile(dir));
  try {
    db.run("INSERT INTO worktrees (id, project_id, name, branch_name, base_ref, mode, abs_path, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'main', 'branch', ?, 'ready', ?, ?)", [id, projectRowId, wtName, wtName, absPath, old, old]);
  } finally { db.close(); }
  return { id, absPath };
}
function worktreeRow(dir: string, id: string): unknown {
  const db = new Database(dbFile(dir), { readonly: true });
  try { return db.query("SELECT * FROM worktrees WHERE id = ?").get(id) ?? null; } finally { db.close(); }
}

/** Boot a scenario, let the post-listen resume chain run, stop, return what it saw. */
async function scenario(name: string, extra: Record<string, string>, opts: { watchMs?: number; sql?: string; staleWorktree?: boolean } = {}) {
  const dir = copySeed(name, opts.sql);
  const wt = opts.staleWorktree ? plantStaleWorktree(dir, name) : null;
  const worktreeBefore = wt ? worktreeRow(dir, wt.id) : null;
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
    worktree: wt ? { before: worktreeBefore, after: worktreeRow(dir, wt.id), folderAfter: fs.existsSync(wt.absPath) } : null,
  };
  console.log(`[${name}] outbound=${JSON.stringify(report.outbound)} relay=${JSON.stringify(report.relay)} model=${JSON.stringify(report.model)} stubs=${JSON.stringify(report.stubs)} rows ${before}->${report.after} board ${JSON.stringify(boardBefore)}->${JSON.stringify(report.boardAfter)} worktree folder=${report.worktree?.folderAfter} row=${report.worktree ? report.worktree.after !== null : "-"}`);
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
  const b = await boot(SEED_DATA, { TOPICS_QUIET: "1" });
  sessionKey = String((await api(b.port, "POST", "/api/topics", { name: "Copia quieta" })).sessionKey);
  const project = await api(b.port, "POST", "/api/projects", { name: "quiet-board", path: BOARD_REPO });
  const boardId = projectIdForPath(String(project.path));
  projectRowId = String(project.id);
  cards.mirror = String((await api(b.port, "POST", `/api/boards/${boardId}/tasks`, { text: "card mirrored from the primary", status: "todo", kind: "product" })).id);
  cards.normal = String((await api(b.port, "POST", `/api/boards/${boardId}/tasks`, { text: "card of this board", status: "todo", kind: "product" })).id);
  cards.waking = String((await api(b.port, "POST", `/api/boards/${boardId}/tasks`, { text: "card that wakes up", status: "backlog", kind: "product" })).id);
  cards.triage = String((await api(b.port, "POST", `/api/boards/${boardId}/tasks`, { text: "backlog card to sort", status: "backlog", kind: "product" })).id);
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
  for (const c of children) if (c.exitCode === null) { c.kill("SIGKILL"); await c.exited; }
  recorder?.stop(true);
  relayRecorder?.stop(true);
  modelRecorder?.stop(true);
});

describe("a started copy of the production DB", () => {
  test("c) CONTROL: without quiet and without lease the cut turn is resumed", async () => {
    const r = await scenario("control", {});
    const resumed = r.stubs.length > 0 || r.after > r.before || r.outbound.some((h) => PROVIDER_HOSTS.some((p) => h.includes(p)));
    if (!resumed) console.log(tail(r));
    expect(resumed).toBe(true);
  }, 90_000);

  test("a) TOPICS_QUIET=1: nothing goes out, the DB and the cards are untouched", async () => {
    const r = await scenario("quiet", { TOPICS_QUIET: "1", [BOOT_TIMER_ENV]: String(QUIET_TIMER_MS) }, { watchMs: QUIET_WATCH_MS, staleWorktree: true });
    const quietLines = r.log.split("\n").filter((l) => l.includes("[quiet] "));
    if (r.outbound.length || r.relay.length || r.stubs.length || r.after !== r.before || !quietLines.length) console.log(tail(r));
    expect(quietLines.length).toBeGreaterThan(0);
    expect(r.outbound).toEqual([]);
    expect(r.relay).toEqual([]);
    expect(r.stubs).toEqual([]);
    expect(r.after).toBe(r.before);
    expect(r.boardAfter).toEqual(r.boardBefore);
    // The worktree GC's first pass is due inside the window: the folder and its row stay as they were.
    expect(r.worktree?.folderAfter).toBe(true);
    expect(r.worktree?.after).toEqual(r.worktree?.before);
  }, 90_000);

  test("d) CONTROL: without quiet the worktree GC removes the same stale worktree", async () => {
    // Auto-dispatch off keeps d about the GC: the dispatcher would otherwise start the seeded cards.
    const r = await scenario("gc-control", { [BOOT_TIMER_ENV]: String(QUIET_TIMER_MS) }, {
      watchMs: QUIET_WATCH_MS, staleWorktree: true, sql: "UPDATE app_settings SET auto_dispatch = 0",
    });
    if (r.worktree?.folderAfter !== false || r.worktree?.after !== null) console.log(tail(r));
    expect(r.worktree?.before).not.toBeNull();
    expect(r.worktree?.folderAfter).toBe(false);
    expect(r.worktree?.after).toBeNull();
  }, 90_000);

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
  }, 90_000);
});
