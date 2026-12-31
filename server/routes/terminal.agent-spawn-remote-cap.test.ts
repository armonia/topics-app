/**
 * The parent chat's spend ceiling on the node road, through the real terminal
 * router: a chat past its ceiling starts nothing on a node, and what a node
 * child spent counts in that ceiling.
 *
 * @covers SUBAGENT-39, SUBAGENT-28
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as net from "net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import { spendCapVerdict } from "../lib/native-subagent-spend";
import { getSubagent, insertSubagent } from "../lib/subagent-store";
import { createTerminalRouter, disconnectBridge } from "./terminal";
import { _setPtyBridgeSocketPath } from "./terminal-bridge-socket";
import type { AppContext } from "../types";

const AGENT_TOKEN = "f".repeat(64);
const PARENT = "topic:capnode";
const ENV = ["TOPICS_HOME", "TOPICS_DISABLE_PTY_BRIDGE", "TOPICS_SUBAGENT_CAP_UNIT", "TOPICS_SUBAGENT_CAP_USD", "TOPICS_SUBAGENT_CHAIN_CAP_USD", "TOPICS_SUBAGENT_PARENT_CAP_USD"] as const;
const originalEnv = Object.fromEntries(ENV.map((n) => [n, process.env[n]]));

let fakeBridge: net.Server | null = null;
let tempRoot = "";
beforeEach(async () => {
  const socketPath = `/tmp/tcs-${crypto.randomUUID().slice(0, 8)}.sock`;
  fakeBridge = net.createServer(() => {});
  await new Promise<void>((ok, ko) => { fakeBridge!.once("error", ko); fakeBridge!.listen(socketPath, ok); });
  _setPtyBridgeSocketPath(socketPath);
  tempRoot = mkdtempSync(join(tmpdir(), "agent-spawn-remote-cap-"));
  process.env.TOPICS_HOME = join(tempRoot, "topics-home");
  mkdirSync(process.env.TOPICS_HOME, { recursive: true });
  writeFileSync(join(process.env.TOPICS_HOME, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_SUBAGENT_CAP_UNIT = "currency";
  process.env.TOPICS_SUBAGENT_CAP_USD = "0";
  process.env.TOPICS_SUBAGENT_CHAIN_CAP_USD = "0";
  process.env.TOPICS_SUBAGENT_PARENT_CAP_USD = "5";
});
afterEach(() => {
  try { closeDatabase(); } catch { /* best effort */ }
  fakeBridge?.close();
  process.env.TOPICS_DISABLE_PTY_BRIDGE = "1";
  disconnectBridge();
  for (const n of ENV) {
    if (originalEnv[n] === undefined) delete process.env[n];
    else process.env[n] = originalEnv[n];
  }
  _setPtyBridgeSocketPath(null);
  rmSync(tempRoot, { recursive: true, force: true });
});

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { env: gitEnv });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

/** A repo with an origin, one paired node with two seats, and a router over both. */
function world() {
  const machineId = "node-fake-cap";
  mkdirSync(join(tempRoot, "state", "nodes"), { recursive: true });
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

  const node = { created: 0, sent: { baseBranch: "", branchBundle: "" }, usage: null as null | { tokens: number; cacheReadTokens: number; costCents: number }, status: "in_progress" };
  const ctx = {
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
      list: () => [{ id: machineId, name: "node", status: "online" as const, baseUrl: "http://fake-node.test", slots: 2 }],
      get: () => ({ baseUrl: "http://fake-node.test" }),
    },
    nodeClient: {
      createRun: async (input: { body: { baseBranch: string; branchBundle: string } }) => {
        node.sent = input.body;
        return { runId: `run-${++node.created}` };
      },
      readRun: async () => ({
        status: node.status, dispatchState: null, dispatchError: null,
        comments: [{ id: "c-1", author: "agent", content: "done", kind: "comment", createdAt: "2026-12-25T10:00:00.000Z" }],
        deliveryBranch: node.sent.baseBranch, deliveryCommit: null, baseSha: null, stat: null, usage: node.usage,
      }),
      // The node hands back the branch it was given: enough for the parent to adopt it.
      fetchBundle: async () => ({ empty: false, bytes: new Uint8Array(Buffer.from(node.sent.branchBundle, "base64")) }),
      cancelRun: async () => {},
    },
  } as unknown as AppContext;

  const router = createTerminalRouter(ctx);
  const base = `http://topics.test/api/sessions/${encodeURIComponent(PARENT)}/agents`;
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const url = new URL(`${base}/${path}`);
    const res = await router(
      new Request(url, { method, headers: { "content-type": "application/json", "x-daemon-token": AGENT_TOKEN }, ...(body ? { body: JSON.stringify(body) } : {}) }),
      url, url.pathname, method,
    );
    return { status: res!.status, json: await res!.json() as Record<string, any> };
  };
  return {
    node,
    spawn: () => call("POST", "spawn", { prompt: "do it", cwd: repo, machine: "node" }),
    read: (id: string) => call("GET", `${id}/read`),
    send: (id: string, body: unknown) => call("POST", `${id}/send`, body),
  };
}

/** A finished local child of the chat that cost `cents`. */
function localChild(id: string, cents: number): void {
  insertSubagent(getDatabase(), {
    id, parentSessionKey: PARENT, name: id, model: null, agentType: null, effort: null, promptSnippet: null,
    cwd: tempRoot, branch: null, claudeSessionId: null, createdAt: new Date().toISOString(),
    runtime: "topics", sessionKey: `topic:${id}`,
  });
  getDatabase().query("INSERT INTO messages (id, session_key, role, content, timestamp, cost_cents) VALUES (?, ?, 'assistant', 'x', ?, ?)")
    .run(crypto.randomUUID(), `topic:${id}`, new Date().toISOString(), cents);
}

test("a chat past its ceiling starts nothing on a node, and the refusal says why", async () => {
  const w = world();
  localChild("spent", 600);
  const res = await w.spawn();
  expect(res.status).toBe(429);
  expect(String(res.json.error)).toContain("sub-agent ceiling per parent chat in 24 hours reached");
  expect(w.node.created).toBe(0);
});

test("what a finished node child spent counts in the parent's ceiling", async () => {
  const w = world();
  localChild("sibling", 0);
  const first = await w.spawn();
  expect(first.status).toBe(200);
  const caps = { unit: "currency" as const, child: 0, chain: 0, parent: 5 };
  expect(spendCapVerdict(getDatabase(), "topic:sibling", caps).over).toBe(false);

  w.node.status = "review";
  w.node.usage = { tokens: 200_000, cacheReadTokens: 1_000_000, costCents: 900 };
  await w.read(first.json.agentId);
  expect(getSubagent(getDatabase(), first.json.agentId)?.state).toBe("retired");
  // Read again after it retired: the report is absolute, so nothing is counted twice.
  await w.read(first.json.agentId);

  expect(spendCapVerdict(getDatabase(), "topic:sibling", caps).over).toBe(true);
  expect(spendCapVerdict(getDatabase(), "topic:sibling", { ...caps, parent: 9.5 }).over).toBe(false);
  const next = await w.spawn();
  expect(next.status).toBe(429);
  expect(w.node.created).toBe(1);

  // The refusal points at raise_cap: it works with a node child's id too.
  const raised = await w.send(first.json.agentId, { input: "go on", raiseCap: true });
  expect(raised.status).toBe(200);
  // The run was over, so the message also goes: it starts the child's next run.
  expect(raised.json).toMatchObject({ raised: true, resumed: true });
  expect((await w.spawn()).status).toBe(200);
});
