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
 *   a) quiet                      -> nothing outside, DB untouched
 *   b) not quiet, broken lease    -> not primary: no provider call, no CLI run
 *   c) CONTROL, no quiet, no lease -> today's behaviour: the turn IS resumed
 *      (without a red-able control a) and b) would prove nothing)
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
import { RESTART_INTERRUPTED_MARKER } from "../../server/lib/boot-partial-sweep";

const ROOT = testTmpDir("quiet-copy-boot");
const BIN = path.join(ROOT, "bin");
const STUB_LOG = path.join(ROOT, "stubs.log");
const SEED_DATA = path.join(ROOT, "seed-data");
const STUBS = ["claude", "codex", "gh", "cloudflared", "ssh", "litestream", "tailscale", "curl", "jcode"];
const PROVIDER_HOSTS = ["anthropic.com", "openai.com", "160.79.104.10"];
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[?::1\]?)(:\d+)?$/;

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

/** A fresh copy of the seeded DB folder, one per scenario. */
function copySeed(name: string): string {
  const dir = path.join(ROOT, `copy-${name}`);
  fs.cpSync(SEED_DATA, dir, { recursive: true });
  return dir;
}

/** Boot a scenario, let the post-listen resume chain run, stop, return what it saw. */
async function scenario(name: string, extra: Record<string, string>) {
  const dir = copySeed(name);
  const before = countMessages(dir);
  hits.length = 0;
  fs.writeFileSync(STUB_LOG, "");
  const b = await boot(dir, extra);
  await Bun.sleep(10_000);
  await stop(b);
  const report = {
    outbound: outbound(), stubs: realStubCalls(), before, after: countMessages(dir), log: b.log(),
  };
  console.log(`[${name}] outbound=${JSON.stringify(report.outbound)} stubs=${JSON.stringify(report.stubs)} rows ${before}->${report.after}`);
  return report;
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

  // Seed: boot once quiet, create a topic, stop, then plant a turn cut by a restart.
  fs.mkdirSync(SEED_DATA, { recursive: true });
  const b = await boot(SEED_DATA, { TOPICS_QUIET: "1" });
  const res = await fetch(`http://127.0.0.1:${b.port}/api/topics`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Copia quieta" }),
  });
  if (res.status !== 201) throw new Error(`create topic: ${res.status} ${await res.text()}`);
  sessionKey = ((await res.json()) as { sessionKey: string }).sessionKey;
  await stop(b);

  const db = new Database(dbFile(SEED_DATA));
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
});

describe("a started copy of the production DB", () => {
  test("c) CONTROL: without quiet and without lease the cut turn is resumed", async () => {
    const r = await scenario("control", {});
    const resumed = r.stubs.length > 0 || r.after > r.before || r.outbound.some((h) => PROVIDER_HOSTS.some((p) => h.includes(p)));
    if (!resumed) console.log(tail(r));
    expect(resumed).toBe(true);
  }, 90_000);

  test("a) TOPICS_QUIET=1: nothing goes out, the DB is untouched", async () => {
    const r = await scenario("quiet", { TOPICS_QUIET: "1" });
    const quietLines = r.log.split("\n").filter((l) => l.includes("[quiet] "));
    if (r.outbound.length || r.stubs.length || r.after !== r.before || !quietLines.length) console.log(tail(r));
    expect(quietLines.length).toBeGreaterThan(0);
    expect(r.outbound).toEqual([]);
    expect(r.stubs).toEqual([]);
    expect(r.after).toBe(r.before);
  }, 90_000);

  test("b) not quiet, lease configured but broken: not primary, no provider call", async () => {
    const r = await scenario("broken-lease", { TOPICS_PRIMARY_LEASE_BUCKET: "no-such-bucket" });
    const provider = r.outbound.filter((h) => PROVIDER_HOSTS.some((p) => h.includes(p)));
    const cli = r.stubs.filter((l) => /^(claude|codex) /.test(l));
    if (provider.length || cli.length || r.after !== r.before) console.log(tail(r));
    expect(provider).toEqual([]);
    expect(cli).toEqual([]);
    expect(r.after).toBe(r.before);
  }, 90_000);
});
