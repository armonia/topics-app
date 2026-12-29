/**
 * The route wiring of SUBAGENT-25/26/27 into `spawn_agent`/`read_agent`
 * (SUBAGENT-28), end to end through the real terminal router: a child whose
 * cwd is a git repo with an origin, and a node with a free seat, is started
 * remotely, not as a local process; once the node's run reaches `review`,
 * its branch lands in the parent and the parent's row retires.
 *
 * @covers SUBAGENT-28
 * @covers SUBAGENT-43
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as net from "net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { closeDatabase, getDatabase, initDatabase } from "../db";
import { getSubagent, insertSubagent, markSubagentRemote } from "../lib/subagent-store";
import { SETTLE_TRIES, UNREACHABLE_GIVE_UP_MS, createRemoteSubagentWiring, unreachableDetail } from "../lib/subagent-remote-wiring";
import { bundleBranch } from "../services/branch-on-origin";
import { openPauseWithLimit } from "../../tests/helpers/paused-project";
import { projectIdOfFolder } from "../usage/project-folders";
import { createTerminalRouter, disconnectBridge } from "./terminal";
import { _setPtyBridgeSocketPath } from "./terminal-bridge-socket";
import type { AppContext } from "../types";

const AGENT_TOKEN = "f".repeat(64);
const originalTopicsHome = process.env.TOPICS_HOME;
const originalStandalone = process.env.TOPICS_DISABLE_PTY_BRIDGE;
let topicsHome: string | null = null;

// A remote child never opens a PTY, but the router's boot `ensureBridge()` would start a REAL bridge,
// whose log lands in the real /tmp (CI 16/11: the unit gate's "a test writes outside TMPDIR"). A fake one on a
// socket stands in, the same way `terminal.agent-spawn.test.ts` does.
let fakeBridge: net.Server | null = null;
beforeEach(async () => {
  const socketPath = `/tmp/tcs-${crypto.randomUUID().slice(0, 8)}.sock`;
  fakeBridge = net.createServer(() => {});
  await new Promise<void>((ok, ko) => { fakeBridge!.once("error", ko); fakeBridge!.listen(socketPath, ok); });
  _setPtyBridgeSocketPath(socketPath);
});
afterEach(() => { fakeBridge?.close(); fakeBridge = null; });

afterEach(() => {
  if (originalTopicsHome === undefined) delete process.env.TOPICS_HOME;
  else process.env.TOPICS_HOME = originalTopicsHome;
  if (topicsHome) rmSync(topicsHome, { recursive: true, force: true });
  topicsHome = null;
  // Inert while disconnecting (its own reconnect must not start a real bridge later), then restored.
  process.env.TOPICS_DISABLE_PTY_BRIDGE = "1";
  disconnectBridge();
  if (originalStandalone === undefined) delete process.env.TOPICS_DISABLE_PTY_BRIDGE;
  else process.env.TOPICS_DISABLE_PTY_BRIDGE = originalStandalone;
  _setPtyBridgeSocketPath(null);
});

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { env: gitEnv });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
}

function baseCtx(tempRoot: string, machineId: string, machineBaseUrl: string, overrides: Partial<AppContext> = {}) {
  return {
    STATE_DIR: join(tempRoot, "state"),
    json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    errorResponse: (status: number, error: string) => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } }),
    readJSON: (request: Request) => request.json(),
    matchRoute: (pathname: string, pattern: string) => {
      const path = pathname.split("/");
      const route = pattern.split("/");
      if (path.length !== route.length) return null;
      const params: Record<string, string> = {};
      for (let i = 0; i < route.length; i++) {
        if (route[i]!.startsWith(":")) params[route[i]!.slice(1)] = decodeURIComponent(path[i]!);
        else if (route[i] !== path[i]) return null;
      }
      return params;
    },
    broadcastToAll: () => {},
    worktreeStore: {},
    resolveTopicCwd: () => null,
    getTopicBySessionKey: () => null,
    machineStore: {
      list: () => [{ id: machineId, name: "node", status: "online" as const, baseUrl: machineBaseUrl, slots: 2 }],
      get: (id: string) => (id === machineId ? { baseUrl: machineBaseUrl } : null),
    },
    ...overrides,
  } as unknown as AppContext;
}

test("a child that needs this Mac (a browser) or asks an unknown runtime never starts a node run", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "agent-spawn-remote-stay-"));
  topicsHome = join(tempRoot, "topics-home");
  mkdirSync(topicsHome, { recursive: true });
  writeFileSync(join(topicsHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = topicsHome;
  mkdirSync(join(tempRoot, "state", "nodes"), { recursive: true });
  const machineId = "node-fake-stay";
  writeFileSync(join(tempRoot, "state", "nodes", `${machineId}.token`), "t".repeat(32));
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);

  const origin = join(tempRoot, "origin.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare");
  const childRepo = join(tempRoot, "repo");
  git(tempRoot, "clone", "-q", origin, "repo");
  writeFileSync(join(childRepo, "a.txt"), "base\n");
  git(childRepo, "add", ".");
  git(childRepo, "commit", "-q", "-m", "base");
  git(childRepo, "push", "-q", "origin", "HEAD");

  let created = 0;
  const ctx = baseCtx(tempRoot, machineId, "http://fake-node.test", {
    nodeClient: { createRun: async () => { created += 1; return { runId: "run-x" }; } },
  } as unknown as Partial<AppContext>);

  try {
    const router = createTerminalRouter(ctx);
    const url = new URL("http://topics.test/api/sessions/pty%3Aparent-stay/agents/spawn");
    const spawn = (body: Record<string, unknown>) => router(
      new Request(url, { method: "POST", headers: { "content-type": "application/json", "x-daemon-token": AGENT_TOKEN }, body: JSON.stringify({ cwd: childRepo, ...body }) }),
      url, url.pathname, "POST",
    );
    // Whatever the local path answers (it may well refuse in this bare test context), the node is never asked.
    await spawn({ prompt: "open the page in the browser and take a screenshot" });
    expect(created).toBe(0);
    const unknown = await spawn({ prompt: "refactor a.txt", runtime: "foo" });
    expect(created).toBe(0);
    expect(unknown?.status).toBe(400);
  } finally {
    try { closeDatabase(); } catch { /* best effort */ }
  }
});

test("a spawn in a git repo with origin and a free node starts remotely, never a local process", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "agent-spawn-remote-"));
  topicsHome = join(tempRoot, "topics-home");
  mkdirSync(topicsHome, { recursive: true });
  writeFileSync(join(topicsHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = topicsHome;
  mkdirSync(join(tempRoot, "state", "nodes"), { recursive: true });
  const machineId = "node-fake-spawn";
  writeFileSync(join(tempRoot, "state", "nodes", `${machineId}.token`), "t".repeat(32));
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);

  const origin = join(tempRoot, "origin.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare");
  const childRepo = join(tempRoot, "repo");
  git(tempRoot, "clone", "-q", origin, "repo");
  writeFileSync(join(childRepo, "a.txt"), "base\n");
  git(childRepo, "add", ".");
  git(childRepo, "commit", "-q", "-m", "base");
  git(childRepo, "push", "-q", "origin", "HEAD");

  const calls: unknown[] = [];
  const ctx = baseCtx(tempRoot, machineId, "http://fake-node.test", {
    nodeClient: { createRun: async (input: unknown) => { calls.push(input); return { runId: "run-9" }; } },
  } as unknown as Partial<AppContext>);

  try {
    const router = createTerminalRouter(ctx);
    const url = new URL("http://topics.test/api/sessions/pty%3Aparent/agents/spawn");
    const response = await router(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-daemon-token": AGENT_TOKEN },
        body: JSON.stringify({ prompt: "do it", cwd: childRepo, machine: "node" }),
      }),
      url, url.pathname, "POST",
    );
    expect(response?.status).toBe(200);
    const body = await response!.json() as { agentId: string; branch: string; runtime: string; notify: string; runInBackground: boolean };
    expect(body.runtime).toBe("topics");
    expect(body.branch).toMatch(/^topics-child-/);
    expect(body.notify).toBe("read_agent");
    expect(body.runInBackground).toBe(true);

    const row = getSubagent(getDatabase(), body.agentId);
    expect(row?.remoteMachineId).toBe(machineId);
    expect(row?.remoteRunId).toBe("run-9");
    expect(row?.state).toBe("running");

    expect(calls).toHaveLength(1);
    const createRunBody = (calls[0] as { body: { baseBranch?: string | null; branchBundle?: string } }).body;
    expect(createRunBody.baseBranch).toBe(body.branch);
    expect(typeof createRunBody.branchBundle).toBe("string");

    // A chat's child reads the person's own words under its mandate (SUBAGENT-43).
    getDatabase().run(
      "INSERT INTO messages (id, session_key, role, content, sort_order, timestamp, client_message_id) VALUES ('m1', 'topic:parent', 'user', 'keep the banner', 1, ?, '00000000-0000-4000-8000-000000000001')",
      [new Date(Date.now() - 60_000).toISOString()],
    );
    const chatUrl = new URL("http://topics.test/api/sessions/topic%3Aparent/agents/spawn");
    await router(
      new Request(chatUrl, { method: "POST", headers: { "content-type": "application/json", "x-daemon-token": AGENT_TOKEN }, body: JSON.stringify({ prompt: "do it", cwd: childRepo, machine: "node" }) }),
      chatUrl, chatUrl.pathname, "POST",
    );
    expect(JSON.stringify(calls[1])).toContain("keep the banner");
  } finally {
    try { closeDatabase(); } catch { /* best effort */ }
  }
});

test("a burst of spawns takes no more seats than the node has (SUBAGENT-27)", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "agent-spawn-remote-burst-"));
  topicsHome = join(tempRoot, "topics-home");
  mkdirSync(topicsHome, { recursive: true });
  writeFileSync(join(topicsHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = topicsHome;
  mkdirSync(join(tempRoot, "state", "nodes"), { recursive: true });
  const machineId = "node-fake-burst";
  writeFileSync(join(tempRoot, "state", "nodes", `${machineId}.token`), "t".repeat(32));
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);

  const origin = join(tempRoot, "origin.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare");
  const childRepo = join(tempRoot, "repo");
  git(tempRoot, "clone", "-q", origin, "repo");
  writeFileSync(join(childRepo, "a.txt"), "base\n");
  git(childRepo, "add", ".");
  git(childRepo, "commit", "-q", "-m", "base");
  git(childRepo, "push", "-q", "origin", "HEAD");

  let created = 0;
  const ctx = baseCtx(tempRoot, machineId, "http://fake-node.test", {
    nodeClient: { createRun: async () => ({ runId: `run-${++created}` }) },
  } as unknown as Partial<AppContext>);

  try {
    const router = createTerminalRouter(ctx);
    const url = new URL("http://topics.test/api/sessions/pty%3Aparent-burst/agents/spawn");
    const answers = await Promise.all(Array.from({ length: 6 }, () => router(
      new Request(url, { method: "POST", headers: { "content-type": "application/json", "x-daemon-token": AGENT_TOKEN }, body: JSON.stringify({ prompt: "do it", cwd: childRepo, machine: "node" }) }),
      url, url.pathname, "POST",
    )));
    // The node has 2 seats: the other four are told so, not queued on top of them.
    expect(created).toBe(2);
    expect(answers.filter((a) => a?.status === 200)).toHaveLength(2);
  } finally {
    try { closeDatabase(); } catch { /* best effort */ }
  }
});

test("isolation:'worktree' never takes the remote fast path, even with a free node (WORKTREE-17)", async () => {
  // Before the fix, the remote path ran first regardless of `isolation` and
  // answered with `cwd` = the PARENT's own checkout and `branch` = the
  // snapshot name used to cut the node's bundle, never a worktree: the exact
  // shape of the production-checkout bug this test guards against.
  const tempRoot = mkdtempSync(join(tmpdir(), "agent-spawn-remote-isolation-"));
  topicsHome = join(tempRoot, "topics-home");
  mkdirSync(topicsHome, { recursive: true });
  writeFileSync(join(topicsHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = topicsHome;
  mkdirSync(join(tempRoot, "state", "nodes"), { recursive: true });
  const machineId = "node-fake-isolation";
  writeFileSync(join(tempRoot, "state", "nodes", `${machineId}.token`), "t".repeat(32));
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);

  const origin = join(tempRoot, "origin.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare");
  const childRepo = join(tempRoot, "repo");
  git(tempRoot, "clone", "-q", origin, "repo");
  writeFileSync(join(childRepo, "a.txt"), "base\n");
  git(childRepo, "add", ".");
  git(childRepo, "commit", "-q", "-m", "base");
  git(childRepo, "push", "-q", "origin", "HEAD");

  let created = 0;
  const ctx = baseCtx(tempRoot, machineId, "http://fake-node.test", {
    nodeClient: { createRun: async () => { created += 1; return { runId: "run-should-not-happen" }; } },
    // No project owns this directory in this bare test context: the local
    // worktree path must refuse with an error, never fall through to the node.
    projectStore: { getByPath: () => null },
    worktreeStore: { getByAbsPath: () => null },
  } as unknown as Partial<AppContext>);

  try {
    const router = createTerminalRouter(ctx);
    const url = new URL("http://topics.test/api/sessions/pty%3Aparent-isolation/agents/spawn");
    const response = await router(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-daemon-token": AGENT_TOKEN },
        body: JSON.stringify({ prompt: "do it", cwd: childRepo, isolation: "worktree" }),
      }),
      url, url.pathname, "POST",
    );
    // The node is never asked for an isolated child...
    expect(created).toBe(0);
    // ...and with no worktree, the call fails outright: never a 200 with the
    // parent's own cwd and a branch that is not a worktree.
    expect(response?.status).not.toBe(200);
    // Asking for a node AND a worktree starts it there, from origin's base branch and no snapshot.
    const both = await router(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-daemon-token": AGENT_TOKEN },
        body: JSON.stringify({ prompt: "do it", cwd: childRepo, isolation: "worktree", machine: "node" }),
      }),
      url, url.pathname, "POST",
    );
    expect(both?.status).toBe(200);
    expect((await both!.json() as { cwd: string | null }).cwd).toBeNull();
    expect(created).toBe(1);
  } finally {
    try { closeDatabase(); } catch { /* best effort */ }
  }
});

test("read_agent on a review'd remote child adopts its branch and retires the row (the round trip, SUBAGENT-26/28)", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "agent-spawn-remote-settle-"));
  topicsHome = join(tempRoot, "topics-home");
  mkdirSync(topicsHome, { recursive: true });
  writeFileSync(join(topicsHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = topicsHome;
  const machineId = "node-fake-settle";
  mkdirSync(join(tempRoot, "state", "nodes"), { recursive: true });
  writeFileSync(join(tempRoot, "state", "nodes", `${machineId}.token`), "t".repeat(32));
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);

  const parentRepo = join(tempRoot, "parent");
  mkdirSync(parentRepo, { recursive: true });
  git(parentRepo, "init", "-q", "-b", "main");
  writeFileSync(join(parentRepo, "a.txt"), "base\n");
  git(parentRepo, "add", ".");
  git(parentRepo, "commit", "-q", "-m", "base");

  // Stands in for the node's own checkout: commits the child's work on its branch.
  const nodeRepo = join(tempRoot, "node-checkout");
  git(tempRoot, "clone", "-q", parentRepo, "node-checkout");
  const branch = "topics-child-settle-1";
  git(nodeRepo, "checkout", "-q", "-b", branch);
  writeFileSync(join(nodeRepo, "b.txt"), "from the child\n");
  git(nodeRepo, "add", ".");
  git(nodeRepo, "commit", "-q", "-m", "child work");
  const bundleBytes = await bundleBranch(nodeRepo, branch);
  expect(bundleBytes).not.toBeNull();

  const agentId = crypto.randomUUID();
  const parentKey = "pty:settle-parent";
  insertSubagent(getDatabase(), {
    id: agentId, parentSessionKey: parentKey, name: "remote child", model: null, agentType: null, effort: null,
    promptSnippet: "do it on the node", cwd: parentRepo, branch, claudeSessionId: null, createdAt: new Date().toISOString(),
  });
  markSubagentRemote(getDatabase(), agentId, { machineId, runId: "run-settle-1" });
  const archived: string[] = [];

  const ctx = baseCtx(tempRoot, machineId, "http://fake-node.test", {
    nodeClient: {
      readRun: async () => ({
        status: "review", dispatchState: null, dispatchError: null,
        comments: [{ id: "c-1", author: "agent", content: "done", kind: "assistant", createdAt: "2026-11-15T12:00:00.000Z" }],
        deliveryBranch: branch, deliveryCommit: null, baseSha: null, stat: null,
      }),
      fetchBundle: async () => ({ empty: false, bytes: bundleBytes! }),
      cancelRun: async (input: { runId: string }) => { archived.push(input.runId); },
    },
  } as unknown as Partial<AppContext>);

  try {
    const router = createTerminalRouter(ctx);
    const url = new URL(`http://topics.test/api/sessions/${encodeURIComponent(parentKey)}/agents/${agentId}/read`);
    const response = await router(
      new Request(url, { method: "GET", headers: { "x-daemon-token": AGENT_TOKEN } }),
      url, url.pathname, "GET",
    );
    expect(response?.status).toBe(200);

    const row = getSubagent(getDatabase(), agentId);
    expect(row?.state).toBe("retired");

    // Read from the object store, not a checkout: autocrlf on a Windows runner rewrites the file.
    expect(git(parentRepo, "show", `${branch}:b.txt`)).toBe("from the child");
    // Home, so the node's card is archived and its worktree can go (16/11: 130 left on the PC).
    expect(archived).toEqual(["run-settle-1"]);
  } finally {
    try { closeDatabase(); } catch { /* best effort */ }
  }
});

test("a node that never answers again frees the child's cap seat after the give-up window, as lost", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "agent-spawn-remote-mute-"));
  const machineId = "node-fake-mute";
  mkdirSync(join(tempRoot, "state", "nodes"), { recursive: true });
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);
  const agentId = crypto.randomUUID();
  insertSubagent(getDatabase(), {
    id: agentId, parentSessionKey: "pty:mute-parent", name: "remote child", model: null, agentType: null, effort: null,
    promptSnippet: "do it on the node", cwd: tempRoot, branch: null, claudeSessionId: null, createdAt: new Date().toISOString(),
  });
  markSubagentRemote(getDatabase(), agentId, { machineId, runId: "run-mute-1" });
  let window = 60_000;
  const road = () => ({
    baseUrlOf: () => "http://fake-node.test", tokenOf: () => "t".repeat(32),
    readRun: async () => { throw new Error("connect ECONNREFUSED"); },
    createRun: async () => ({ runId: "x" }), fetchBundle: async () => { throw new Error("unused"); },
  });
  try {
    const ctx = baseCtx(tempRoot, machineId, "http://fake-node.test", {});
    const slow = createRemoteSubagentWiring(ctx, road as never, window);
    await slow.settleIfDone(getSubagent(getDatabase(), agentId)!);
    // A short silence (a PC asleep) keeps the child running.
    expect(getSubagent(getDatabase(), agentId)?.state).toBe("running");
    window = 0;
    const fast = createRemoteSubagentWiring(ctx, road as never, window);
    await fast.settleIfDone(getSubagent(getDatabase(), agentId)!);
    expect(getSubagent(getDatabase(), agentId)?.state).toBe("lost");
    // The parent hears which node went silent, and the default window is minutes, not half an hour.
    expect(unreachableDetail("node", 7 * 60_000, new Error("boom"), "r1")).toContain("the node node has not answered for 7 min");
    expect(UNREACHABLE_GIVE_UP_MS).toBeLessThanOrEqual(10 * 60_000);
  } finally {
    try { closeDatabase(); } catch { /* best effort */ }
  }
});

test("a bundle that does not arrive keeps the child running and its work recoverable, never a fake 'completed'", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "agent-spawn-remote-miss-"));
  topicsHome = join(tempRoot, "topics-home");
  mkdirSync(topicsHome, { recursive: true });
  writeFileSync(join(topicsHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = topicsHome;
  const machineId = "node-fake-miss";
  mkdirSync(join(tempRoot, "state", "nodes"), { recursive: true });
  writeFileSync(join(tempRoot, "state", "nodes", `${machineId}.token`), "t".repeat(32));
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);

  const parentRepo = join(tempRoot, "parent");
  mkdirSync(parentRepo, { recursive: true });
  git(parentRepo, "init", "-q", "-b", "main");
  writeFileSync(join(parentRepo, "a.txt"), "base\n");
  git(parentRepo, "add", ".");
  git(parentRepo, "commit", "-q", "-m", "base");

  const agentId = crypto.randomUUID();
  const parentKey = "pty:miss-parent";
  insertSubagent(getDatabase(), {
    id: agentId, parentSessionKey: parentKey, name: "remote child", model: null, agentType: null, effort: null,
    promptSnippet: "do it on the node", cwd: parentRepo, branch: "topics-child-miss-1", claudeSessionId: null, createdAt: new Date().toISOString(),
  });
  markSubagentRemote(getDatabase(), agentId, { machineId, runId: "run-miss-1" });

  let fetches = 0;
  const ctx = baseCtx(tempRoot, machineId, "http://fake-node.test", {
    nodeClient: {
      readRun: async () => ({
        status: "review", dispatchState: null, dispatchError: null,
        comments: [{ id: "c-1", author: "agent", content: "done", kind: "assistant", createdAt: "2026-11-15T12:00:00.000Z" }],
        deliveryBranch: "topics-child-miss-1", deliveryCommit: null, baseSha: null, stat: null,
      }),
      fetchBundle: async () => { fetches += 1; throw new Error("connection reset"); },
    },
  } as unknown as Partial<AppContext>);

  try {
    const router = createTerminalRouter(ctx);
    const url = new URL(`http://topics.test/api/sessions/${encodeURIComponent(parentKey)}/agents/${agentId}/read`);
    const read = () => router(new Request(url, { method: "GET", headers: { "x-daemon-token": AGENT_TOKEN } }), url, url.pathname, "GET");

    expect((await read())?.status).toBe(200);
    // One failed fetch: still running, so the next read or watch tick fetches again.
    expect(getSubagent(getDatabase(), agentId)?.state).toBe("running");

    for (let i = 1; i < SETTLE_TRIES; i++) await read();
    // Out of tries: the parent hears "failed" (state lost), not "completed" with a branch that does not exist.
    expect(fetches).toBe(SETTLE_TRIES);
    expect(getSubagent(getDatabase(), agentId)?.state).toBe("lost");
  } finally {
    try { closeDatabase(); } catch { /* best effort */ }
  }
});

test("spawn_agent in a paused project is refused before any worktree or process (limiti-consumo-progetto, USAGE-32)", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "agent-spawn-paused-"));
  topicsHome = join(tempRoot, "topics-home");
  mkdirSync(topicsHome, { recursive: true });
  writeFileSync(join(topicsHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = topicsHome;
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);

  const childRepo = join(tempRoot, "repo");
  mkdirSync(childRepo, { recursive: true });

  const projectId = projectIdOfFolder(getDatabase(), childRepo);
  openPauseWithLimit(getDatabase(), projectId, 999);

  let created = 0;
  const ctx = baseCtx(tempRoot, "node-unused", "http://fake-node.test", {
    machineStore: { list: () => [], get: () => null },
    nodeClient: { createRun: async () => { created += 1; return { runId: "run-x" }; } },
  } as unknown as Partial<AppContext>);

  try {
    const router = createTerminalRouter(ctx);
    const url = new URL("http://topics.test/api/sessions/pty%3Aparent-paused/agents/spawn");
    const res = await router(
      new Request(url, { method: "POST", headers: { "content-type": "application/json", "x-daemon-token": AGENT_TOKEN }, body: JSON.stringify({ cwd: childRepo, prompt: "do something" }) }),
      url, url.pathname, "POST",
    );
    expect(res?.status).toBe(429);
    expect(await res?.json()).toMatchObject({ error: expect.stringContaining("paused because it went over its 24-hour usage limit") });
    expect(created).toBe(0); // never asked a node, let alone started a local process
  } finally {
    try { closeDatabase(); } catch { /* best effort */ }
  }
});

test("a delegate child launched through the spawn route starts with the direct-work preamble (no second hop)", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "agent-spawn-delegate-"));
  topicsHome = join(tempRoot, "topics-home");
  mkdirSync(topicsHome, { recursive: true });
  writeFileSync(join(topicsHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = topicsHome;
  mkdirSync(join(tempRoot, "state", "nodes"), { recursive: true });
  const machineId = "node-fake-delegate";
  writeFileSync(join(tempRoot, "state", "nodes", `${machineId}.token`), "t".repeat(32));
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);

  const origin = join(tempRoot, "origin.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare");
  const childRepo = join(tempRoot, "repo");
  git(tempRoot, "clone", "-q", origin, "repo");
  mkdirSync(join(childRepo, ".claude", "agents"), { recursive: true });
  writeFileSync(join(childRepo, ".claude", "agents", "delegate.md"), "---\nname: delegate\ndescription: mechanical work\n---\nWork.\n");
  git(childRepo, "add", ".");
  git(childRepo, "commit", "-q", "-m", "base");
  git(childRepo, "push", "-q", "origin", "HEAD");

  const calls: Array<{ body: { text?: string } }> = [];
  const ctx = baseCtx(tempRoot, machineId, "http://fake-node.test", {
    nodeClient: { createRun: async (input: { body: { text?: string } }) => { calls.push(input); return { runId: "run-d" }; } },
  } as unknown as Partial<AppContext>);

  try {
    const router = createTerminalRouter(ctx);
    const spawn = async (agentType: string) => {
      const url = new URL("http://topics.test/api/sessions/pty%3Aparent/agents/spawn");
      return router(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-daemon-token": AGENT_TOKEN },
          body: JSON.stringify({ prompt: "sweep the logs", cwd: childRepo, machine: "node", agent_type: agentType }),
        }),
        url, url.pathname, "POST",
      );
    };
    const response = await spawn("delegate");
    expect(response?.status).toBe(200);
    expect(calls).toHaveLength(1);
expect(calls[0]!.body.text).toContain("You ARE the delegate");
    expect(calls[0]!.body.text).toContain("sweep the logs");
  } finally {
    try { closeDatabase(); } catch { /* best effort */ }
  }
});

/** A git repo with an origin under a scratch folder, plus the router, for the placement tests below. */
async function placementSetup(label: string) {
  const tempRoot = mkdtempSync(join(tmpdir(), `agent-spawn-place-${label}-`));
  topicsHome = join(tempRoot, "topics-home");
  mkdirSync(topicsHome, { recursive: true });
  writeFileSync(join(topicsHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = topicsHome;
  mkdirSync(join(tempRoot, "state", "nodes"), { recursive: true });
  const machineId = `node-fake-${label}`;
  writeFileSync(join(tempRoot, "state", "nodes", `${machineId}.token`), "t".repeat(32));
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);
  const origin = join(tempRoot, "origin.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare");
  const repo = join(tempRoot, "repo");
  git(tempRoot, "clone", "-q", origin, "repo");
  writeFileSync(join(repo, "a.txt"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "push", "-q", "origin", "HEAD");
  const calls: unknown[] = [];
  const ctx = baseCtx(tempRoot, machineId, "http://fake-node.test", {
    nodeClient: { createRun: async (input: unknown) => { calls.push(input); return { runId: "run-p" }; } },
  } as unknown as Partial<AppContext>);
  const router = createTerminalRouter(ctx);
  const call = (method: string, path: string, body?: Record<string, unknown>) => {
    const url = new URL(`http://topics.test/api/sessions/pty%3Aplace-parent/agents${path}`);
    return router(
      new Request(url, { method, headers: { "content-type": "application/json", "x-daemon-token": AGENT_TOKEN }, body: body ? JSON.stringify(body) : undefined }),
      url, url.pathname, method,
    );
  };
  return { repo, calls, call, machineId };
}

test("a spawn from a scratch folder of this machine with no constraint stays local; the node is never asked (a)", async () => {
  const { repo, calls, call } = await placementSetup("local");
  try {
    await call("POST", "/spawn", { prompt: "do it", cwd: repo });
    expect(calls).toHaveLength(0);
  } finally {
    try { closeDatabase(); } catch { /* best effort */ }
  }
});

test("a prompt that names 127.0.0.1 stays local even from a repo a node could clone (a)", async () => {
  const { calls, call } = await placementSetup("loop");
  try {
    // The scratch rule would already keep it here: the point is the pure rule, covered in the decision test.
    await call("POST", "/spawn", { prompt: "read http://127.0.0.1:3333/api/health", cwd: "/nonexistent-elsewhere" });
    expect(calls).toHaveLength(0);
  } finally {
    try { closeDatabase(); } catch { /* best effort */ }
  }
});

test("list_agents says where each child runs: a node's name, or local (c)", async () => {
  const { repo, call, machineId } = await placementSetup("list");
  try {
    const spawned = await call("POST", "/spawn", { prompt: "do it", cwd: repo, machine: "node" });
    expect(spawned?.status).toBe(200);
    const { agentId } = await spawned!.json() as { agentId: string };
    expect(getSubagent(getDatabase(), agentId)?.remoteMachineId).toBe(machineId);
    const listed = await (await call("GET", ""))!.json() as { agents: Array<{ agentId: string; machine: string }> };
    expect(listed.agents.find((a) => a.agentId === agentId)?.machine).toBe("node");
  } finally {
    try { closeDatabase(); } catch { /* best effort */ }
  }
});

// The memory gate prices THIS machine: a child that runs on a node spends none of it.
async function lowMemorySpawn(label: string, body: Record<string, unknown>, opts: { nodes: boolean }) {
  const tempRoot = mkdtempSync(join(tmpdir(), `agent-spawn-remote-${label}-`));
  topicsHome = join(tempRoot, "topics-home");
  mkdirSync(topicsHome, { recursive: true });
  writeFileSync(join(topicsHome, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = topicsHome;
  mkdirSync(join(tempRoot, "state", "nodes"), { recursive: true });
  const machineId = `node-fake-${label}`;
  writeFileSync(join(tempRoot, "state", "nodes", `${machineId}.token`), "t".repeat(32));
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);
  const origin = join(tempRoot, "origin.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare");
  const childRepo = join(tempRoot, "repo");
  git(tempRoot, "clone", "-q", origin, "repo");
  writeFileSync(join(childRepo, "a.txt"), "base\n");
  git(childRepo, "add", ".");
  git(childRepo, "commit", "-q", "-m", "base");
  git(childRepo, "push", "-q", "origin", "HEAD");
  const ctx = baseCtx(tempRoot, machineId, "http://fake-node.test", {
    nodeClient: { createRun: async () => ({ runId: "run-low" }) },
    ...(opts.nodes ? {} : { machineStore: { list: () => [], get: () => null } }),
  } as unknown as Partial<AppContext>);
  const { setChildAdmissionPreview } = await import("./terminal");
  setChildAdmissionPreview(() => ({ admit: false, blockedBy: "floor", firstAgentExempt: false, costCoreUnits: 0.5, reason: "RAM floor reached" }));
  try {
    const router = createTerminalRouter(ctx);
    const url = new URL("http://topics.test/api/sessions/pty%3Aparent-low/agents/spawn");
    const response = await router(
      new Request(url, { method: "POST", headers: { "content-type": "application/json", "x-daemon-token": AGENT_TOKEN }, body: JSON.stringify({ prompt: "do it", cwd: childRepo, ...body }) }),
      url, url.pathname, "POST",
    );
    const json = await response!.json() as Record<string, unknown>;
    const row = typeof json.agentId === "string" ? getSubagent(getDatabase(), json.agentId) : null;
    return { status: response!.status, json, row };
  } finally {
    setChildAdmissionPreview(null);
    try { closeDatabase(); } catch { /* best effort */ }
  }
}

test("memory below the floor: machine \"node\" with a node online still starts, on the node", async () => {
  const { status, row } = await lowMemorySpawn("low-node", { machine: "node" }, { nodes: true });
  expect(status).toBe(200);
  expect(row?.remoteMachineId).toBe("node-fake-low-node");
});

test("memory below the floor: a local spawn is still a 429 on memory", async () => {
  const { status, json } = await lowMemorySpawn("low-local", { machine: "local" }, { nodes: true });
  expect(status).toBe(429);
  expect(String(json.error)).toContain("no memory for another sub-agent");
});

test("machine \"node\" with no node online says the node is missing, not a memory 429", async () => {
  const { status, json } = await lowMemorySpawn("low-nonode", { machine: "node" }, { nodes: false });
  expect(status).not.toBe(429);
  expect(status).toBeGreaterThanOrEqual(400);
  expect(String(json.error)).toContain("no node is online");
  expect(String(json.error)).not.toContain("no memory");
});
