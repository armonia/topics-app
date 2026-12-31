/**
 * SHARED BENCH OF THE `primary-role-two-servers-*` FILES (not a test).
 *
 * The scenarios used to live in one file that took ~130 s because they shared one
 * fleet booted once and walked it through every stage in order. They are split
 * so the unit runner (one `bun test` process per file) can run them in parallel;
 * each file boots its own servers, with ports from `freePorts()` and a root from
 * `testTmpDir()`, so nothing collides. This module holds what they have in
 * common: the server harness, the API helpers and the staged fleet setup.
 */
import { expect } from "bun:test";
import { Database } from "bun:sqlite";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePorts, PROJECT_ROOT, spawnedServerHostEnv, testTmpDir, waitForSpawnedServer } from "./helpers";
import { slackMs } from "../helpers/time-slack";
import { guardAgainstOrphans, registerOrphanRoot, releaseFromOrphanGuard, retireOrphanGuard } from "../helpers/orphan-guard";
import { removeFinishedTestTmpDirs } from "../setup/test-tmp-dirs";
import { killProcessTree } from "../../server/lib/process-tree";

export const EPOCH_HEADER = "x-topics-primary-epoch";
export const MACHINE_HEADER = "x-topics-machine-id";
export const STALE_CODE = "stale_primary_epoch";
/** Longer than the dispatcher grace (6 s) and the scheduled-cards interval (15 s). */
export const QUIET_WINDOW_MS = 22_000;

export interface ServerUnderTest {
  name: string;
  root: string;
  port: number;
  tunnelPort: number;
  tunnelHttpPort: number;
  modelProxyPort: number;
  child: ReturnType<typeof Bun.spawn> | null;
  boots: number;
  /** Extra variables a file needs on its server (the e2e routes, for one). */
  env?: Record<string, string>;
}

export interface TaskView {
  id: string;
  projectId: string;
  status: string;
  dispatchState: string | null;
  dispatchError: string | null;
  dispatchAttempts: number;
  assignedTopicId: string | null;
}

export const running: ServerUnderTest[] = [];

export function makeServer(name: string): ServerUnderTest {
  const root = testTmpDir(`primary-${name}`);
  // `-t`/`.only` still run every `describe` callback during discovery, so this
  // root can exist without the boot that would otherwise register it below.
  registerOrphanRoot(root);
  for (const dir of ["data", "home", "app-data", "topics-home", "public"]) mkdirSync(join(root, dir), { recursive: true });
  const [port, tunnelPort, tunnelHttpPort, modelProxyPort] = freePorts(4) as [number, number, number, number];
  return { name, root, port, tunnelPort, tunnelHttpPort, modelProxyPort, child: null, boots: 0 };
}

export const base = (s: ServerUnderTest) => `http://127.0.0.1:${s.port}`;
export const logOf = (s: ServerUnderTest) => {
  try { return readFileSync(join(s.root, `server-${s.boots}.log`), "utf8").slice(-4000); } catch { return ""; }
};

// `freePorts()` only probes that a port is free at that instant: with thousands
// of ephemeral ports handed out across the whole CI matrix, another process can
// grab the same number before this child ever binds it, and the real server
// then dies on EADDRINUSE (seen on the tunnel port, run 44993066166). A fresh
// draw of every dynamic port and one retry turns that race into a flake nobody
// chases instead of a red `unit` job.
export async function boot(s: ServerUnderTest): Promise<void> {
  // The ports are drawn HERE on the first boot, not in `makeServer`: that runs
  // at test discovery, and a free port held idle for the minutes the fleet
  // takes to boot and pair (the third server boots last) is a port the kernel
  // hands to anybody else's outgoing socket in the meantime. Later boots keep
  // the numbers, because the pairing already recorded them in the other servers.
  if (s.boots === 0) redrawPorts(s);
  try {
    await bootOnce(s);
  } catch (err) {
    const log = logOf(s);
    if (!/EADDRINUSE/.test(log)) throw err;
    redrawPorts(s);
    await bootOnce(s);
  }
}

function redrawPorts(s: ServerUnderTest): void {
  [s.port, s.tunnelPort, s.tunnelHttpPort, s.modelProxyPort] = freePorts(4) as [number, number, number, number];
}

export async function bootOnce(s: ServerUnderTest, opts: { deadlineMs?: number } = {}): Promise<void> {
  s.boots += 1;
  const home = join(s.root, "home");
  const logFd = openSync(join(s.root, `server-${s.boots}.log`), "w");
  s.child = Bun.spawn(["bun", "run", "server.ts"], {
    cwd: PROJECT_ROOT,
    // Built from scratch, never spread from process.env: an inherited port or
    // data dir would point the child at the live app.
    env: {
      PATH: process.env.PATH ?? "",
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      NO_TLS: "1",
      // The child already has its own isolated dirs; without this a run from a card worktree switches the tunnel ports off.
      TOPICS_ALLOW_WORKTREE_PROD: "1",
      BUN_PORT: String(s.port),
      PORT: String(s.port),
      DATA_DIR: join(s.root, "data"),
      TOPICS_DATA_DIR: join(s.root, "data"),
      HOME: home,
      // os.homedir() reads USERPROFILE on Windows: without it the child would see the real home.
      USERPROFILE: home,
      APP_DATA_DIR: join(s.root, "app-data"),
      TOPICS_HOME: join(s.root, "topics-home"),
      // Without it the child's tmpdir() is the machine's /tmp, where the server writes `topics-mcp/`.
      TMPDIR: tmpdir(),
      TOPICS_PUBLIC_DIR: join(s.root, "public"),
      TOPICS_BROWSER_SWEEP: "0",
      TOPICS_DISABLE_PTY_BRIDGE: "1",
      TOPICS_PTY_SOCKET: join(s.root, "pty.sock"),
      TOPICS_AI_BRIDGE: "0",
      TOPICS_AI_BRIDGE_SOCKET: join(s.root, "ai.sock"),
      TOPICS_HUB_URL: "http://127.0.0.1:9",
      TOPICS_TUNNEL_PORT: String(s.tunnelPort),
      TOPICS_TUNNEL_HTTP_PORT: String(s.tunnelHttpPort),
      TOPICS_MODEL_PROXY_PORT: String(s.modelProxyPort),
      ...spawnedServerHostEnv(),
      ...s.env,
    },
    stdout: logFd,
    stderr: logFd,
    // Its own process group: a server that spawns anything of its own (a
    // worktree, a tunnel helper) is reachable through ONE signal to -pid,
    // instead of leaving grandchildren behind when the server itself is
    // SIGTERM'd. `stop()` below relies on this.
    detached: true,
  });
  closeSync(logFd);
  // Registered BEFORE the readiness probe below: a run cut while the server is
  // still booting is exactly how the orphans of card 617a7a68 were born.
  guardAgainstOrphans({ groupLeaderPid: s.child.pid, root: s.root });
  if (!running.includes(s)) running.push(s);
  const startedAt = Date.now();
  const bound = await waitForSpawnedServer({
    child: s.child,
    topicsHome: join(s.root, "topics-home"),
    port: s.port,
    deadlineMs: opts.deadlineMs ?? slackMs(90_000),
  });
  // A squatter on the drawn port moved the server to an ephemeral one: every
  // later call, and every later boot, goes where it really listens.
  if (bound !== null) { s.port = bound; return; }
  const alive = s.child.exitCode === null;
  throw new Error(`server ${s.name} boot ${s.boots} did not answer (${alive ? "process alive, never answered" : `process exited with ${s.child.exitCode}`}, port ${s.port}, after ${Math.round((Date.now() - startedAt) / 1000)}s)\n${logOf(s)}`);
}

export async function stop(s: ServerUnderTest): Promise<void> {
  if (!s.child) return;
  const child = s.child;
  s.child = null;
  // `group: true` also signals -pid: the server's own process group, which
  // catches anything it spawned itself, not just the server process.
  await killProcessTree(child.pid, slackMs(5000), { group: true });
  await Promise.race([child.exited, Bun.sleep(slackMs(10_000))]);
  if (child.exitCode === null) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    child.kill("SIGKILL");
  }
  await child.exited;
  releaseFromOrphanGuard(child.pid);
}

export function writePrimaryState(s: ServerUnderTest, primaryMachineId: string, epoch: number): void {
  writeFileSync(join(s.root, "app-data", "primary-state.json"), JSON.stringify({ primaryMachineId, epoch, since: new Date().toISOString() }));
}

export function primaryRow(s: ServerUnderTest): { primary_machine_id: string | null; epoch: number } {
  return withDb(s, (db) => db.query("SELECT primary_machine_id, epoch FROM primary_state WHERE id = 1").get() as { primary_machine_id: string | null; epoch: number });
}

export function channelOf(s: ServerUnderTest): { channel_device_id: string | null; channel_machine_id: string | null } | null {
  return withDb(s, (db) => db.query("SELECT channel_device_id, channel_machine_id FROM primary_state WHERE id = 1").get() as { channel_device_id: string | null; channel_machine_id: string | null } | null);
}

export async function api<T>(s: ServerUnderTest, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base(s)}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${s.name} ${method} ${path} answered ${res.status}: ${text}`);
  return JSON.parse(text) as T;
}

/**
 * A pairing request exactly as a Topics server sends it: the machine id and the
 * epoch travel as headers, so a declaration can be reproduced without booting a
 * whole server for it. The owner of the target approves through the real route,
 * as a person clicking the card would. Returns the status of the request (a
 * replaced primary is refused at the door) and the device id it was given.
 */
export async function pairAsMachine(target: ServerUnderTest, declared: { machineId: string; epoch?: number }): Promise<{ status: number; deviceId: string | null }> {
  const tunnel = `http://127.0.0.1:${target.tunnelHttpPort}`;
  const headers: Record<string, string> = { [MACHINE_HEADER]: declared.machineId };
  if (declared.epoch !== undefined) headers[EPOCH_HEADER] = String(declared.epoch);
  const asked = await fetch(`${tunnel}/api/auth/pair/request`, { method: "POST", headers });
  if (!asked.ok) return { status: asked.status, deviceId: null };
  const { requestId } = await asked.json() as { requestId: string };
  const approved = await api<{ deviceId: string }>(target, "POST", "/api/auth/pair/approve", { requestId });
  return { status: asked.status, deviceId: approved.deviceId };
}

/** A project with auto-dispatch on; returns the board id the cards live under. */
export async function autoDispatchBoard(s: ServerUnderTest, name: string): Promise<string> {
  const dir = join(s.root, "projects", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name }));
  const project = await api<{ id: string }>(s, "POST", "/api/projects", { name, path: realpathSync(dir) });
  await api(s, "PATCH", `/api/boards/${project.id}/settings`, { autoDispatch: true, dispatchUseWorktree: false });
  return project.id;
}

export async function createCard(s: ServerUnderTest, board: string, body: Record<string, unknown>): Promise<TaskView> {
  return api<TaskView>(s, "POST", `/api/boards/${board}/tasks`, { kind: "product", ...body });
}

export async function readCard(s: ServerUnderTest, card: TaskView): Promise<TaskView> {
  const view = await api<{ task: TaskView }>(s, "GET", `/api/boards/${card.projectId}/tasks/${card.id}`);
  return view.task;
}

/** The dispatcher's claim ran on this card: it left todo, spent an attempt, or got a chip other than "queued". */
export function claimed(t: TaskView): boolean {
  return t.status !== "todo" || t.dispatchAttempts > 0 || t.assignedTopicId !== null
    || (t.dispatchState !== null && t.dispatchState !== "queued");
}

export async function waitClaimed(s: ServerUnderTest, card: TaskView): Promise<TaskView> {
  const until = Date.now() + slackMs(40_000);
  let last = card;
  while (Date.now() < until) {
    last = await readCard(s, card);
    if (claimed(last)) return last;
    await Bun.sleep(500);
  }
  throw new Error(`${s.name} never claimed card ${card.id}: ${JSON.stringify(last)}\n${logOf(s)}`);
}

/** The cookie a server keeps for one of its nodes, read from the token file its pairing wrote. */
export function nodeCookie(s: ServerUnderTest, machineId: string): string {
  for (const file of new Bun.Glob(`**/nodes/${machineId}.token`).scanSync({ cwd: s.root, dot: true })) {
    return `topics_device=${readFileSync(join(s.root, file), "utf8").trim()}`;
  }
  throw new Error(`${s.name} holds no token for node ${machineId}`);
}

export function withDb<T>(s: ServerUnderTest, fn: (db: Database) => T): T {
  const db = new Database(join(s.root, "data", "topics.db"));
  try {
    db.run("PRAGMA busy_timeout = 10000");
    return fn(db);
  } finally { db.close(); }
}

export async function status(url: string, epoch?: string, init: RequestInit = {}): Promise<{ status: number; code: string | null }> {
  const headers = new Headers(init.headers);
  if (epoch !== undefined) headers.set(EPOCH_HEADER, epoch);
  const res = await fetch(url, { ...init, headers });
  const text = await res.text();
  let code: string | null = null;
  try { code = (JSON.parse(text) as { code?: string }).code ?? null; } catch { /* not JSON */ }
  return { status: res.status, code };
}

/** The four doors a replaced primary could knock on: nodes API, model proxy, TLS tunnel, plain tunnel. */
export function doors(s: ServerUnderTest): Record<string, (epoch?: string) => Promise<{ status: number; code: string | null }>> {
  const messages = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", messages: [] }) };
  return {
    nodes: (epoch) => status(`${base(s)}/api/nodes/delegated-requests`, epoch),
    modelProxy: (epoch) => status(`http://127.0.0.1:${s.modelProxyPort}/v1/messages`, epoch, messages),
    tunnel: (epoch) => status(`http://127.0.0.1:${s.tunnelPort}/api/system/status`, epoch),
    tunnelHttp: (epoch) => status(`http://127.0.0.1:${s.tunnelHttpPort}/api/system/status`, epoch),
  };
}

/** Boots a virgin server only to read its own machine id, then stops it. */
export async function learnMachineId(s: ServerUnderTest): Promise<string> {
  await boot(s);
  const { machines } = await api<{ machines: { id: string; baseUrl: string | null }[] }>(s, "GET", "/api/machines");
  const local = machines.filter((m) => m.baseUrl === null);
  expect(local.length, "a virgin server knows only its own machine").toBe(1);
  await stop(s);
  return local[0]!.id;
}

/** The tunnel door opens a moment after the main one: asked too soon, the pairing answers 502. */
async function opened(door: string): Promise<void> {
  const until = Date.now() + slackMs(10_000);
  while (!(await fetch(door).then(() => true, () => false))) {
    if (Date.now() > until) throw new Error(`${door} never opened`);
    await Bun.sleep(100);
  }
}

/**
 * The real pairing: A asks through B's tunnel port, B's owner approves, A
 * collects the node session. Then B adopts A's epoch from A's heartbeat probe.
 * Returns B's row id on A.
 */
export async function pairAndAdopt(a: ServerUnderTest, b: ServerUnderTest, machineA: string, epoch: number): Promise<string> {
  const door = `http://127.0.0.1:${b.tunnelHttpPort}`;
  await opened(door);
  const pairing = await api<{ pairingId: string }>(a, "POST", "/api/machines/pair", { baseUrl: door });
  const { requests } = await api<{ requests: { id: string }[] }>(b, "GET", "/api/auth/pair/pending");
  expect(requests).toHaveLength(1);
  const approved = await api<{ deviceId: string }>(b, "POST", "/api/auth/pair/approve", { requestId: requests[0]!.id });
  const paired = await api<{ state: string; machine?: { id: string } }>(a, "GET", `/api/machines/pair/${pairing.pairingId}`);
  expect(paired.state).toBe("approved");
  expect(channelOf(b), "the pairing recorded A as B's channel").toEqual({ channel_device_id: approved.deviceId, channel_machine_id: machineA });

  // The heartbeat probe calls B's /api/nodes/* every 30 s with A's epoch header.
  const until = Date.now() + slackMs(45_000);
  while (Date.now() < until && primaryRow(b).epoch !== epoch) await Bun.sleep(500);
  expect(primaryRow(b), `B adopted the epoch A sent\n${logOf(b)}`).toMatchObject({ primary_machine_id: machineA, epoch });
  // The line reaches the log a moment after the row: it is waited for too.
  const adopted = `[primary] adopted epoch ${epoch} from ${machineA}`;
  const logged = Date.now() + slackMs(5_000);
  while (Date.now() < logged && !logOf(b).includes(adopted)) await Bun.sleep(100);
  expect(logOf(b)).toContain(adopted);
  expect(JSON.parse(readFileSync(join(b.root, "app-data", "primary-state.json"), "utf8"))).toMatchObject({ primaryMachineId: machineA, epoch });
  expect(primaryRow(a)).toMatchObject({ primary_machine_id: machineA, epoch });
  return paired.machine!.id;
}

/**
 * A is the primary at `epoch` (planted before the boot, as production keeps it),
 * B is a virgin node that the real pairing teaches. Returns A's machine id and
 * B's row on A.
 */
export async function bootPairedFleet(a: ServerUnderTest, b: ServerUnderTest, epoch: number): Promise<{ machineA: string; nodeBOnA: string }> {
  const machineA = await learnMachineId(a);
  writePrimaryState(a, machineA, epoch);
  // B is a virgin node: no primary chosen, epoch 0, until the pairing teaches it.
  await Promise.all([boot(a), boot(b)]);
  expect(primaryRow(b)).toMatchObject({ primary_machine_id: null, epoch: 0 });
  return { machineA, nodeBOnA: await pairAndAdopt(a, b, machineA, epoch) };
}

/** D, a third server that is not the fleet's primary, pairs B after A did. Returns D's machine id and B's row on D. */
export async function pairServerD(d: ServerUnderTest, b: ServerUnderTest, machineA: string): Promise<{ machineD: string; nodeBOnD: string }> {
  await boot(d);
  const { machines } = await api<{ machines: { id: string; baseUrl: string | null }[] }>(d, "GET", "/api/machines");
  const machineD = machines.filter((m) => m.baseUrl === null)[0]!.id;

  const before = channelOf(b);
  expect(before?.channel_machine_id, "B's channel is still A before D shows up").toBe(machineA);

  const opened = await api<{ pairingId: string }>(d, "POST", "/api/machines/pair", { baseUrl: `http://127.0.0.1:${b.tunnelHttpPort}` });
  const { requests } = await api<{ requests: { id: string }[] }>(b, "GET", "/api/auth/pair/pending");
  expect(requests).toHaveLength(1);
  await api(b, "POST", "/api/auth/pair/approve", { requestId: requests[0]!.id });
  const paired = await api<{ state: string; machine?: { id: string } }>(d, "GET", `/api/machines/pair/${opened.pairingId}`);
  expect(paired.state).toBe("approved");

  expect(channelOf(b), "D's pairing left B's channel exactly as it was").toEqual(before);
  return { machineD, nodeBOnD: paired.machine!.id };
}

export async function cleanupServers(): Promise<void> {
  await Promise.all(running.map((s) => stop(s)));
  // The preload sweeps roots BEFORE this hook (registered first, at module
  // load): on a server still running here - B never stops mid-test, D is
  // rebooted by the last test and left up - that first sweep races a live
  // server writing into its own root and silently leaves it behind. Now that
  // every server above is confirmed dead, retrying the same sweep removes
  // what the first pass could not.
  removeFinishedTestTmpDirs(null);
  // Every server stopped and its root gone above: the watchdog has nothing
  // left to watch, and its own poll (250 ms) would otherwise race the check
  // that runs right after this process exits.
  retireOrphanGuard();
}
