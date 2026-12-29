/**
 * A child on a node whose node goes silent, forgets the run, or has finished and is
 * written to again, through the real terminal router and the real watch tick.
 *
 * @covers SUBAGENT-27
 * @covers SUBAGENT-28
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as net from "net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { closeDatabase, getDatabase, initDatabase } from "../db";
import { getSubagent } from "../lib/subagent-store";
import { createRemoteSubagentWiring, type RemoteRoad } from "../lib/subagent-remote-wiring";
import { NodeError, type CreateRunBody, type NodeRunReport } from "../services/node-client";
import { createTerminalRouter, disconnectBridge, setSubAgentExitHandler } from "./terminal";
import { _setPtyBridgeSocketPath } from "./terminal-bridge-socket";
import type { AppContext } from "../types";

const AGENT_TOKEN = "f".repeat(64);
const PARENT = "topic:parent-silence";
const originalTopicsHome = process.env.TOPICS_HOME;
const originalStandalone = process.env.TOPICS_DISABLE_PTY_BRIDGE;
let root = "";
const realNow = Date.now;
/**
 * Moves the clock the silence is measured on. Put it back BEFORE any git runs: the shared
 * GitHub queue spaces fetches by `Date.now`, and a clock that goes back leaves it waiting.
 */
const jumpTo = (at: number) => { const from = realNow(); Date.now = () => at + (realNow() - from); };
let fakeBridge: net.Server | null = null;

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { env: gitEnv });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

beforeEach(async () => {
  const socketPath = `/tmp/tcs-${crypto.randomUUID().slice(0, 8)}.sock`;
  fakeBridge = net.createServer(() => {});
  await new Promise<void>((ok, ko) => { fakeBridge!.once("error", ko); fakeBridge!.listen(socketPath, ok); });
  _setPtyBridgeSocketPath(socketPath);
  root = mkdtempSync(join(tmpdir(), "agent-remote-silence-"));
  const home = join(root, "topics-home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = home;
  initDatabase(resolve(import.meta.dir, "../.."), root);
  git(root, "init", "-q", "--bare", "origin.git");
  git(root, "clone", "-q", join(root, "origin.git"), "repo");
  writeFileSync(join(root, "repo", "a.txt"), "base\n");
  git(join(root, "repo"), "add", ".");
  git(join(root, "repo"), "commit", "-q", "-m", "base");
  git(join(root, "repo"), "push", "-q", "origin", "HEAD");
});

afterEach(() => {
  Date.now = realNow;
  setSubAgentExitHandler(null as never);
  fakeBridge?.close();
  if (originalTopicsHome === undefined) delete process.env.TOPICS_HOME;
  else process.env.TOPICS_HOME = originalTopicsHome;
  // Inert while disconnecting (its own reconnect must not start a real bridge later), then restored.
  process.env.TOPICS_DISABLE_PTY_BRIDGE = "1";
  disconnectBridge();
  if (originalStandalone === undefined) delete process.env.TOPICS_DISABLE_PTY_BRIDGE;
  else process.env.TOPICS_DISABLE_PTY_BRIDGE = originalStandalone;
  _setPtyBridgeSocketPath(null);
  try { closeDatabase(); } catch { /* best effort */ }
  rmSync(root, { recursive: true, force: true });
});

const said = (id: string, content: string, kind = "comment") =>
  ({ id, author: "agent:child", content, kind, createdAt: `2026-01-01T00:00:0${id.length}.000Z` });

/** A node in memory: what it answers about its latest run is set by the test. */
function fakeNode() {
  const node = {
    created: [] as CreateRunBody[],
    cancelled: [] as string[],
    error: null as Error | null,
    status: "in_progress",
    comments: [] as Array<ReturnType<typeof said>>,
    usage: null as NodeRunReport["usage"],
  };
  const road: RemoteRoad = {
    baseUrlOf: () => "http://node.test",
    tokenOf: () => "t".repeat(32),
    createRun: async ({ body }) => { node.created.push(body); return { runId: `run-${node.created.length}` }; },
    readRun: async (input) => {
      if (node.error) throw node.error;
      const since = (input as { since?: string }).since;
      return {
        status: node.status, dispatchState: null, dispatchError: null,
        comments: node.comments.filter((c) => !since || c.createdAt >= since),
        deliveryBranch: node.created.at(-1)!.baseBranch ?? null, deliveryCommit: null, baseSha: null, stat: null,
        usage: node.usage,
      };
    },
    // The node "delivers" the very commit it was handed.
    fetchBundle: async () => ({ empty: false, bytes: new Uint8Array(Buffer.from(node.created.at(-1)!.branchBundle!, "base64")) }),
    cancelRun: async ({ runId }) => { node.cancelled.push(runId); },
  };
  return { node, road };
}

function setup() {
  const { node, road } = fakeNode();
  const machine = { id: "pc", name: "PC", status: "online" as const, baseUrl: "http://node.test", slots: 4 };
  const ctx = {
    STATE_DIR: join(root, "state"),
    APP_DATA_DIR: join(root, "data"),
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
    machineStore: { list: () => [machine], get: () => machine },
    remoteNode: road,
  } as unknown as AppContext;
  const router = createTerminalRouter(ctx);
  const results: Array<{ status: string; text: string; turn: number; detail: string }> = [];
  setSubAgentExitHandler((info) => {
    results.push({ status: info.outcome.status, text: info.outcome.text, turn: info.turn ?? 0, detail: JSON.stringify(info.outcome.reason ?? null) });
  });
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const url = new URL(`http://topics.test/api/sessions/${encodeURIComponent(PARENT)}/agents/${path}`);
    const res = await router(new Request(url, {
      method, headers: { "content-type": "application/json", "x-daemon-token": AGENT_TOKEN },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }), url, url.pathname, method);
    return { status: res!.status, body: await res!.json() as Record<string, unknown> };
  };
  // The watch's own tick, driven by hand.
  const wiring = createRemoteSubagentWiring(ctx, () => road);
  const tick = async (id: string) => {
    const row = getSubagent(getDatabase(), id)!;
    if (row.state === "running") await wiring.settleIfDone(row);
  };
  const spawn = async () => {
    const res = await call("POST", "spawn", { cwd: join(root, "repo"), prompt: "refactor a.txt", machine: "node" });
    expect(res.status).toBe(200);
    return res.body.agentId as string;
  };
  return { node, call, tick, spawn, results };
}

const minutes = (n: number) => n * 60_000;
const silent = () => new NodeError("unreachable", "read run: the node did not answer");
const readText = (body: Record<string, unknown>) => (body.events as Array<{ text: string }>).map((e) => e.text);

test("a node silent for 7 minutes and then back delivers the whole turn, once", async () => {
  const { node, call, tick, spawn, results } = setup();
  const id = await spawn();
  node.comments = [said("a", "first half")];
  expect(readText((await call("GET", `${id}/read`)).body)).toEqual(["first half"]);

  const t0 = Date.now();
  node.error = silent();
  await tick(id);
  jumpTo(t0 + minutes(7));
  await tick(id);
  expect(getSubagent(getDatabase(), id)!.state).toBe("running");
  expect(results).toEqual([]);
  // A read while it is silent answers what is already known, and says it is waiting.
  const waiting = await call("GET", `${id}/read`);
  expect(waiting.status).toBe(200);
  expect(readText(waiting.body)).toEqual(["first half"]);
  expect(String(waiting.body.waiting)).toContain("waiting for the node");

  Date.now = realNow;
  node.error = null;
  node.status = "review";
  node.comments.push(said("bb", "second half", "delivery"));
  await call("GET", `${id}/read`);
  await tick(id);
  await call("GET", `${id}/read`);
  expect(results.length).toBe(1);
  expect(results[0]).toMatchObject({ status: "completed", text: "first half\n\nsecond half" });
  expect(getSubagent(getDatabase(), id)!.state).toBe("retired");
});

test("a node that says it does not know the run fails the child at once, with the reason", async () => {
  const { node, tick, spawn, results } = setup();
  const id = await spawn();
  node.error = new NodeError("not_found", "read run answered 404: run not found", 404);
  await tick(id);
  expect(getSubagent(getDatabase(), id)!.state).toBe("lost");
  expect(results[0]).toMatchObject({ status: "failed" });
  expect(results[0]!.detail).toContain("no longer has run run-1");
});

test("a node silent past the declared ceiling of 24 hours fails the child", async () => {
  const { node, tick, spawn, results } = setup();
  const id = await spawn();
  const t0 = Date.now();
  node.error = silent();
  await tick(id);
  jumpTo(t0 + minutes(24 * 60 + 1));
  await tick(id);
  expect(getSubagent(getDatabase(), id)!.state).toBe("lost");
  expect(results[0]!.detail).toContain("has not answered");
});

for (const ending of ["finished", "lost"] as const) {
  test(`send_to_agent to a node child that ${ending === "lost" ? "was lost" : "finished"} starts a new run`, async () => {
    const { node, call, tick, spawn, results } = setup();
    const id = await spawn();
    node.usage = { tokens: 100, cacheReadTokens: 0, costCents: 10 };
    node.comments = [said("a", "done once", "delivery")];
    if (ending === "finished") node.status = "review";
    else node.error = new NodeError("not_found", "read run answered 404: run not found", 404);
    await tick(id);
    expect(results.length).toBe(1);

    node.error = null;
    node.status = "in_progress";
    node.comments = [];
    node.usage = null;
    const sent = await call("POST", `${id}/send`, { input: "now add a test" });
    expect(sent).toMatchObject({ status: 200, body: { ok: true, resumed: true } });
    expect(node.created.length).toBe(2);
    expect(node.created[1]!.originTaskId).toBe(id);
    expect(node.created[1]!.text).toContain("refactor a.txt");
    expect(node.created[1]!.text).toContain("now add a test");
    expect(getSubagent(getDatabase(), id)).toMatchObject({ state: "running", remoteRunId: "run-2" });

    // Still at work: no second message into it.
    expect((await call("POST", `${id}/send`, { input: "and another" })).status).toBe(409);

    node.status = "review";
    node.comments = [said("bb", "done twice", "delivery")];
    node.usage = { tokens: 40, cacheReadTokens: 0, costCents: 4 };
    await tick(id);
    expect(results.length).toBe(2);
    expect(results[1]).toMatchObject({ status: "completed", text: "done twice", turn: 2 });
    // Usage is per run: the second run's 40 tokens are not swallowed by the first one's 100.
    const spent = getDatabase().query("SELECT SUM(tokens) t FROM subagent_remote_spend WHERE subagent_id = ?").get(id) as { t: number };
    expect(spent.t).toBe(ending === "finished" ? 140 : 40);
  });
}
