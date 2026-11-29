/**
 * THE LIFECYCLE LEAVES NOTHING BEHIND: restart, crash, stop and boot after a cut launch,
 * each followed by the same count (`countLosses`) that the live database is read with.
 *
 * Runs the real server (`scripts/start-test-server.sh`) on one data folder under /tmp,
 * on a free port, with the ai-bridge broker on as production has it, and the fake CLI
 * that keeps its transcript (`helpers/fake-claude-transcript.ts`). Nothing here talks
 * to the live server: the port, the sockets, the home and the database are all the
 * folder's own, and it is removed at the end.
 *
 *   1. planned restart (`POST /__daemon/restart-when-idle`) with a chat turn in flight;
 *   2. crash (SIGKILL) in the middle of a turn, then a boot;
 *   3. stop (SIGTERM) in the middle of a turn, a pause, a boot;
 *   4. the state a cut leaves in a launch on a node (a card `starting` with no run, a card
 *      pinned to this machine with the `queued` chip, a mail `pending` its yes), planted
 *      before the boot: after it no card may stay stuck (needs LOSSLESS-02);
 *   4b. a mail cut by a stop (`delivering`): after the boot the sent folder is searched
 *      (fake gws, nothing found) and the mail is sent again, exactly once;
 *   5. sleep (lid closed): server, broker and CLI frozen together with SIGSTOP past
 *      every silence window of the bridge, then SIGCONT; the turn must end, nothing lost.
 *      Harsher than a real sleep: there the monotonic clock stops too, here every timer
 *      wakes up late at once.
 *
 * Every step prints one line, `server · <step> · perdite N`, which the bar
 * (`scripts/prova-ciclo-di-vita`) shows as it is. allow-italian: script name
 * @covers LOSSLESS-01
 * @covers LOSSLESS-02
 * @covers LOSSLESS-08
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { countLosses, type Losses } from "../../server/lib/lifecycle-losses";
import { slackMs } from "../helpers/time-slack";

const REPO = resolve(import.meta.dir, "..", "..");
// Unix socket paths have a 104-byte cap on macOS: /tmp, not os.tmpdir().
const DATA = mkdtempSync("/tmp/cdv-");
const HOME = join(DATA, ".home");
const TOPICS_HOME = join(DATA, ".topics-home");
const PROJECT = join(DATA, "project");
let port = 0;
let server: ReturnType<typeof Bun.spawn> | null = null;
let boot = 0;
let sessionKey = "";
let sessionId = "";

function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const p = s.port;
  s.stop(true);
  return p;
}

const base = () => `http://127.0.0.1:${port}`;
const serverLog = () => (existsSync(join(DATA, `server-${boot}.log`)) ? readFileSync(join(DATA, `server-${boot}.log`), "utf8") : "");

async function startServer(extraEnv: Record<string, string> = {}): Promise<void> {
  boot += 1;
  const logFd = openSync(join(DATA, `server-${boot}.log`), "w");
  server = Bun.spawn(["bash", join(REPO, "scripts", "start-test-server.sh")], {
    cwd: REPO,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      LANG: "C.UTF-8",
      BUN_PORT: String(port),
      DATA_DIR: DATA,
      TOPICS_AI_BRIDGE: "1",
      TOPICS_AI_BRIDGE_SOCKET: join(DATA, "ai.sock"),
      TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS: "60000",
      TOPICS_PTY_SOCKET: join(DATA, "pty.sock"),
      ...extraEnv,
    },
    stdout: logFd,
    stderr: logFd,
  });
  closeSync(logFd);
  const until = Date.now() + slackMs(60_000);
  while (Date.now() < until) {
    const r = await fetch(`${base()}/api/topics`).catch(() => null);
    if (r?.ok) return;
    await Bun.sleep(250);
  }
  throw new Error(`server boot ${boot} did not answer:\n${serverLog()}`);
}

/**
 * Waits for the server to leave. True when it left on its own inside `ms`; false when it
 * had to be killed (it is gone either way, so the next step starts clean, but the caller
 * must not read a forced kill as a clean exit).
 */
async function exited(ms: number): Promise<boolean> {
  if (!server) return true;
  const left = await Promise.race([server.exited.then(() => true), Bun.sleep(slackMs(ms)).then(() => false)]);
  if (!left) { server.kill("SIGKILL"); await server.exited; }
  server = null;
  return left;
}

/** SIGTERM, as the source watcher sends it, and wait for the exit: true when it left on its own. */
async function stopServer(): Promise<boolean> {
  server?.kill("SIGTERM");
  return exited(30_000);
}

/** SIGKILL: no shutdown handler runs, nothing is marked. */
async function crashServer(): Promise<boolean> {
  server?.kill("SIGKILL");
  return exited(10_000);
}

/** Every process of this copy: the ones naming the data folder (server, broker, PTY bridge) and their descendants (the CLI). */
function copyProcesses(): number[] {
  const seen = new Set<number>();
  const pids = (args: string[]) => Bun.spawnSync(["pgrep", ...args]).stdout.toString().split("\n").filter(Boolean).map(Number);
  const queue = [...pids(["-f", DATA]), ...(server?.pid ? [server.pid] : [])];
  while (queue.length > 0) {
    const pid = queue.pop()!;
    if (seen.has(pid) || pid === process.pid) continue;
    seen.add(pid);
    queue.push(...pids(["-P", String(pid)]));
  }
  return [...seen];
}

function signalAll(pids: number[], signal: "SIGSTOP" | "SIGCONT"): void {
  for (const pid of pids) { try { process.kill(pid, signal); } catch { /* gone */ } }
}

/** POST /api/chat; resolves when the stream ends (a restart ends it early, on purpose). */
function sendTurn(content: string): Promise<void> {
  return (async () => {
    const res = await fetch(`${base()}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }] }),
    });
    if (!res.ok || !res.body) throw new Error(`POST /api/chat answered ${res.status}`);
    const reader = res.body.getReader();
    for (;;) if ((await reader.read()).done) break;
  })().catch(() => { /* a restart cuts the stream on purpose */ });
}

function readDb<T>(fn: (db: Database) => T): T {
  const d = new Database(join(DATA, "topics.db"), { readonly: true });
  try { return fn(d); } finally { d.close(); }
}

const assistantTexts = (): string[] =>
  readDb((d) => (d.query("SELECT content FROM messages WHERE session_key = ? AND role = 'assistant' ORDER BY sort_order").all(sessionKey) as { content: string }[]).map((r) => r.content));

async function waitFor(what: string, check: () => boolean, ms = 30_000): Promise<void> {
  const until = Date.now() + slackMs(ms);
  while (Date.now() < until) {
    try { if (check()) return; } catch { /* DB busy: ask again */ }
    await Bun.sleep(200);
  }
  throw new Error(`timed out waiting for ${what}\n--- server log ---\n${serverLog().slice(-4000)}`);
}

function transcriptPath(): string | null {
  const root = join(HOME, ".claude", "projects");
  if (!existsSync(root)) return null;
  for (const dir of readdirSync(root)) {
    const p = join(root, dir, `${sessionId}.jsonl`);
    if (existsSync(p)) return p;
  }
  return null;
}

const CUT_SEND = "cdv-cut-send";
const WAITING_MAIL = "mail:cdv-waiting-mail";
/** Plants a deliveries row as a cut or a wait leaves it, an hour old. */
function planDelivery(w: Database, key: string, kind: string, state: string, payload: string | null): void {
  const hour = new Date(Date.now() - 3_600_000).toISOString();
  w.run("INSERT INTO deliveries (key, kind, state, attempts, payload_json, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)", [key, kind, state, payload, hour, hour]);
}
const deliveryState = (key: string): string | null =>
  readDb((d) => (d.query("SELECT state FROM deliveries WHERE key = ?").get(key) as { state: string } | null)?.state ?? null);

const userLines = (): number => {
  const p = transcriptPath();
  return p ? (readFileSync(p, "utf8").match(/"type":"user"/g) ?? []).length : 0;
};

/** The same count the live database is read with, on the copy's own database. */
function losses(staleMin: number): Losses {
  return readDb((d) => {
    const local = (d.query("SELECT id FROM machines WHERE hostname = ?").get(hostname()) as { id: string } | null)?.id ?? null;
    return countLosses(d, Date.now(), { staleMin, localMachineId: local, breakersFile: join(DATA, "node-breakers.json") });
  });
}

function expectNoLosses(step: string, staleMin: number): void {
  const l = losses(staleMin);
  console.log(`server · ${step} · perdite ${l.total}`);
  expect(l.cutTurns.ids, `${step}: turns cut and not resumed`).toEqual([]);
  expect(l.stuckCards.ids, `${step}: cards stuck`).toEqual([]);
  expect(l.outbox.ids, `${step}: deliveries left in the queue`).toEqual([]);
  expect(l.idleSeats.ids, `${step}: seats idle on a live machine`).toEqual([]);
}

/** Ask the running server for a graceful restart through the real route. */
async function restartWhenIdle(): Promise<void> {
  const token = (JSON.parse(readFileSync(join(TOPICS_HOME, "daemon-state.json"), "utf8")) as { token: string }).token;
  const res = await fetch(`${base()}/__daemon/restart-when-idle`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  expect(res.status).toBe(202);
}

beforeAll(() => {
  port = freePort();
  mkdirSync(PROJECT, { recursive: true });
  mkdirSync(join(HOME, ".local", "bin"), { recursive: true });
  const cli = join(HOME, ".local", "bin", "claude");
  writeFileSync(cli, `#!/usr/bin/env bash\nexec "${process.execPath}" "${join(import.meta.dir, "helpers", "fake-claude-transcript.ts")}" "$@"\n`);
  chmodSync(cli, 0o755);
});

afterAll(async () => {
  // Cleanup, not a step: a server that has to be killed here is already reported by the step that stopped it.
  await stopServer();
  // The broker and the PTY bridge outlive the server by design; they are found by
  // the data folder in their command line, which only this file uses.
  const ours = () => Bun.spawnSync(["pgrep", "-f", DATA]).stdout.toString().split("\n").filter(Boolean).map(Number);
  for (const pid of ours()) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
  for (let i = 0; i < 40 && ours().length > 0; i++) await Bun.sleep(250);
  for (const pid of ours()) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  if (process.env.KEEP_TEST_DATA) return;
  rmSync(DATA, { recursive: true, force: true });
  await Bun.sleep(2_000);
  rmSync(DATA, { recursive: true, force: true });
});

describe("the lifecycle of a server copy loses nothing", () => {
  it("starts clean: a chat with one answered turn, zero losses", async () => {
    await startServer();
    const created = await fetch(`${base()}/api/topics`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Lifecycle copy", provider: "claude-code", projectPath: PROJECT }),
    });
    expect(created.ok).toBe(true);
    const topic = (await created.json()) as { id: string; sessionKey?: string };
    sessionKey = topic.sessionKey ?? `topic:${topic.id.slice(0, 8)}`;
    await sendTurn("first");
    await waitFor("the first answer", () => assistantTexts().some((t) => t.includes("remembers:0")));
    sessionId = readDb((d) => (d.query("SELECT claude_session_id AS id FROM claude_code_sessions WHERE session_key = ?").get(sessionKey) as { id: string }).id);
    expect(sessionId).toBeTruthy();
    expectNoLosses("avvio", 0);
  }, slackMs(120_000));

  it("planned restart with a turn in flight", async () => {
    const turn = sendTurn("second SLOW:6000");
    await waitFor("the second turn to start", () => userLines() === 2, 15_000);
    await restartWhenIdle();
    expect(await exited(90_000), "the server did not leave on its own after the planned restart (it had to be killed)").toBe(true);
    await startServer();
    await turn;
    await waitFor("the second answer after the restart", () => assistantTexts().some((t) => t.includes("remembers:1")), 60_000);
    expectNoLosses("riavvio pianificato", 0);
  }, slackMs(240_000));

  it("crash in the middle of a turn, then a boot", async () => {
    const turn = sendTurn("third SLOW:6000");
    await waitFor("the third turn to start", () => userLines() === 3, 15_000);
    expect(await crashServer(), "the crashed server did not die").toBe(true);
    await startServer();
    await turn;
    await waitFor("the third answer after the crash", () => assistantTexts().some((t) => t.includes("remembers:2")), 60_000);
    expectNoLosses("crash", 0);
  }, slackMs(240_000));

  it("stop in the middle of a turn, a pause, a boot", async () => {
    const turn = sendTurn("fourth SLOW:5000");
    await waitFor("the fourth turn to start", () => userLines() === 4, 15_000);
    expect(await stopServer(), "the server ignored SIGTERM and had to be killed").toBe(true);
    await Bun.sleep(3_000);
    await startServer();
    await turn;
    await waitFor("the fourth answer after the stop", () => assistantTexts().some((t) => t.includes("remembers:3")), 60_000);
    expectNoLosses("stop e ripresa", 0);
  }, slackMs(240_000));

  it("a launch cut on a node leaves no card stuck after the boot", async () => {
    expect(await stopServer(), "the server ignored SIGTERM and had to be killed").toBe(true);
    // What a cut leaves: the claim wrote `starting` and the run was never created, or a
    // card is pinned to this machine with the `queued` chip. Planted before the boot.
    const w = new Database(join(DATA, "topics.db"));
    const hour = new Date(Date.now() - 3_600_000).toISOString();
    const project = "cdv-project";
    w.run("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES (?, 'cdv', 'cdv', ?, ?, ?)", [project, PROJECT, hour, hour]);
    const local = (w.query("SELECT id FROM machines WHERE hostname = ?").get(hostname()) as { id: string }).id;
    const now = new Date().toISOString();
    w.run(
      `INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, base_url, last_heartbeat_at, last_seen_at, created_at, updated_at)
       VALUES ('cdv-node', 'cdv-node', 'cdv-node', '', '', '1', 'online', 'http://127.0.0.1:9', ?, ?, ?, ?)`,
      [now, now, now, now],
    );
    const card = (id: string, machine: string, chip: string) =>
      w.run(
        `INSERT INTO tasks (id, project_id, text, status, dispatch_state, machine_id, in_progress_at, node_run_open, dispatch_attempts, created_at, updated_at)
         VALUES (?, ?, ?, 'in_progress', ?, ?, ?, 0, 1, ?, ?)`,
        [id, project, id, chip, machine, hour, hour, hour],
      );
    card("cdv-starting", "cdv-node", "starting");
    card("cdv-pinned", local, "queued");
    // A mail waiting for the person's yes (`pending`) is a plain wait and never a loss.
    planDelivery(w, WAITING_MAIL, "mail", "pending", JSON.stringify({ sessionKey, account: "x", to: "a@example.com", subject: "s", body: "b", frozen: { dir: "", files: [] } }));
    w.close();
    await startServer();
    // Two reconcile rounds: the boot one and the first ten-second one.
    await Bun.sleep(15_000);
    expect(deliveryState(WAITING_MAIL), "a mail waiting for its yes must survive the boot as it was").toBe("pending");
    expectNoLosses("lancio tagliato su un nodo", 1);
  }, slackMs(240_000));

  // A MAIL CUT BY A STOP RESUMES BY ITSELF (decided 28/11). The boot judges the `delivering`
  // row `unknown`, waits (TOPICS_MAIL_RECONCILE_DELAY_MS, shrunk here from the CLI deadline
  // plus 30 s), searches the sent folder through the fake gws, finds nothing and sends it
  // again, once. The fake records every call, so "exactly one +send" is counted, not assumed.
  it("a mail cut by a stop is checked against the sent folder and sent again, once", async () => {
    expect(await stopServer(), "the server ignored SIGTERM and had to be killed").toBe(true);
    const calls = join(DATA, "gws-calls.log");
    const gws = join(DATA, "fake-gws");
    writeFileSync(gws, [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> "${calls}"`,
      'case " $* " in',
      `  *" +triage "*) echo '{"messages":[]}' ;;`,
      `  *" +send "*) echo '{"id":"cdv-resent"}' ;;`,
      "  *) exit 3 ;;",
      "esac",
    ].join("\n"));
    chmodSync(gws, 0o755);
    // `delivering` is written before the CLI is called: a server that dies mid-send leaves this row.
    const w = new Database(join(DATA, "topics.db"));
    planDelivery(w, CUT_SEND, "mail", "delivering", JSON.stringify({
      sessionKey, account: "cdv", to: "someone@example.test", subject: "Cut send", body: "Cut by a stop.", frozen: { dir: "", files: [] },
    }));
    w.close();
    await startServer({
      TOPICS_MAIL_CLI: gws,
      TOPICS_MAIL_ACCOUNT: "cdv",
      TOPICS_MAIL_FROM: "cdv@example.test",
      TOPICS_MAIL_ACCOUNTS: "cdv:cdv@example.test",
      TOPICS_MAIL_RECONCILE_DELAY_MS: "1000",
    });
    await waitFor("the cut mail to be settled", () => deliveryState(CUT_SEND) === "delivered", 30_000);
    const sends = readFileSync(calls, "utf8").split("\n").filter((l) => l.includes(" +send "));
    expect(sends, "the cut mail must leave exactly once").toHaveLength(1);
    expect(readFileSync(calls, "utf8")).toContain("+triage --query in:sent to:someone@example.test after:");
    // No grace: the boot stamps `unknown` with the current time, so any grace would hide it.
    const outbox = losses(0).outbox;
    console.log(`server · invio tagliato · perdite ${outbox.count}`);
    expect(outbox.ids, "a mail the stop cut must not stay `unknown`").toEqual([]);
  }, slackMs(240_000));

  it("sleep with a turn in flight: everything frozen past the silence windows, then woken", async () => {
    expect(await stopServer(), "the server ignored SIGTERM and had to be killed").toBe(true);
    // The bridge's silence windows shrunk to seconds (test-only overrides, ai-bridge-client.ts),
    // so a freeze of 10 s is past every one of them.
    await startServer({ TOPICS_AI_BRIDGE_WATCHDOG_MS: "1000", TOPICS_AI_BRIDGE_PONG_MS: "3000", TOPICS_AI_BRIDGE_ACK_MS: "2000" });
    const turn = sendTurn("fifth SLOW:6000");
    await waitFor("the fifth turn to start", () => userLines() === 5, 15_000);
    const frozen = copyProcesses();
    expect(frozen.length, "no process of the copy found to freeze").toBeGreaterThan(0);
    signalAll(frozen, "SIGSTOP");
    await Bun.sleep(10_000);
    signalAll(frozen, "SIGCONT");
    await turn;
    await waitFor("the fifth answer after the sleep", () => assistantTexts().some((t) => t.includes("remembers:4")), 60_000);
    expectNoLosses("sonno", 0);
  }, slackMs(240_000));
});
