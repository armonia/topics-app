/**
 * A `spawn_agent` child this machine cannot start now leaves for a paired node
 * (SUBAGENT-42), through the real terminal router, database, turn ceiling and
 * native engine. The chat route and the node are fakes; git is real, with a
 * bare repository as origin.
 * @covers SUBAGENT-42
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir, installDaemonToken } from "./helpers";
import { createTurnCeiling, setSharedTurnCeiling, turnCeilingDefaults, type TurnCeiling } from "../../server/services/turn-ceiling";
import { _setPtyBridgeSocketPath } from "../../server/routes/terminal-bridge-socket";
import { bundleBranch } from "../../server/services/branch-on-origin";
import type { AppContext, Topic } from "../../server/types";

const ROOT = testTmpDir("subagent-node-overflow");
const PARENT = "topic:5b0c1a22";
const ORIGIN = `${ROOT}/origin.git`;
const REPO = `${ROOT}/repo`;
const NODE_REPO = `${ROOT}/node-checkout`;
let TOKEN = "";
let previousStateDir: string | undefined;
// A fake bridge on a socket: no real one starts, and no PTY is ever opened here.
const SOCKET = `/tmp/tno-${crypto.randomUUID().slice(0, 8)}.sock`;
let fakeBridge: net.Server;

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { env: gitEnv });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
}

type RunBody = { text: string; baseBranch?: string | null; branchBundle?: string };
let ctx: AppContext;
let router: (req: Request, url: URL, pathname: string, method: string) => Promise<Response | null> | Response | null;
let ceiling: TurnCeiling;
let hot = false;
let nodeOnline = true;
const runs: RunBody[] = [];
const localTurns: string[] = [];
/** What the node answers for a run: null = still working. */
let delivery: { branch: string; bundle: Uint8Array } | null = null;

async function fakeChatRoute(req: Request, _url: URL, pathname: string): Promise<Response | null> {
  if (pathname !== "/api/chat") return Response.json({ ok: false });
  const body = await req.json() as { sessionKey: string };
  localTurns.push(body.sessionKey);
  return Response.json({ error: "no engine in this test" }, { status: 503 });
}

async function call(path: string, method: string, body?: object): Promise<{ status: number; body: Record<string, unknown> }> {
  const url = new URL(`http://h/api/sessions/${encodeURIComponent(PARENT)}/agents${path}`);
  const res = await router(new Request(url, {
    method, headers: { "content-type": "application/json", "x-daemon-token": TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  }), url, url.pathname, method);
  return { status: res!.status, body: await res!.json() as Record<string, unknown> };
}
const spawn = (body: Record<string, unknown>) => call("/spawn", "POST", { prompt: "Refactor a.txt.", cwd: REPO, ...body });
const rowOf = (id: string) => ctx.db.query("SELECT state, remote_machine_id, queued_prompt, session_key, branch FROM subagents WHERE id = ?").get(id) as
  { state: string; remote_machine_id: string | null; queued_prompt: string | null; session_key: string | null; branch: string | null };

async function until(what: string, probe: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  // TOPICS_DATA_DIR wins over DATA_DIR, and the scheduled review runs each touched
  // file with one inside its checkout: pin it too, or the context opens "live" state.
  previousStateDir = process.env.TOPICS_DATA_DIR;
  process.env.TOPICS_DATA_DIR = join(ROOT, "data");
  TOKEN = installDaemonToken();
  fs.mkdirSync(ORIGIN, { recursive: true });
  git(ORIGIN, "init", "-q", "--bare", "-b", "main");
  git(ROOT, "clone", "-q", ORIGIN, "repo");
  git(REPO, "checkout", "-q", "-B", "main");
  fs.writeFileSync(join(REPO, "a.txt"), "base\n");
  git(REPO, "add", ".");
  git(REPO, "commit", "-q", "-m", "base");
  git(REPO, "push", "-q", "origin", "main");
  git(ROOT, "clone", "-q", ORIGIN, "node-checkout");

  ctx = await createTestAppContext();
  const now = new Date().toISOString();
  ctx.saveSingleTopic({
    id: "5b0c1a22-0000-4000-8000-000000000001", name: PARENT, slug: "parent", parentId: null, links: [], sessionKey: PARENT,
    color: "#aabbcc", icon: "chat", createdAt: now, updatedAt: now, archived: false, model: "claude-sonnet-5-5", projectPath: REPO,
  } as Topic);
  ctx.machineStore = {
    list: () => nodeOnline ? [{ id: "pc", name: "permanent-node", status: "online", baseUrl: "https://pc.local", slots: 6 }] : [],
    get: () => ({ baseUrl: "https://pc.local" }),
  } as unknown as AppContext["machineStore"];
  ctx.remoteNode = undefined;
  ctx.nodeClient = {
    createRun: async (input: { body: RunBody }) => { runs.push(input.body); return { runId: `run-${runs.length}` }; },
    readRun: async () => ({
      status: delivery ? "review" : "in_progress", dispatchState: null, dispatchError: null, comments: [],
      deliveryBranch: delivery?.branch ?? null, deliveryCommit: null, baseSha: null, stat: null,
    }),
    fetchBundle: async () => ({ empty: false, bytes: delivery!.bundle }),
    cancelRun: async () => {},
    codingModels: async () => ["claude-sonnet-5-5"],
  } as unknown as AppContext["nodeClient"];
  fs.mkdirSync(join(ctx.STATE_DIR, "nodes"), { recursive: true });
  fs.writeFileSync(join(ctx.STATE_DIR, "nodes", "pc.token"), "t".repeat(32));

  delete process.env.TOPICS_DISABLE_PTY_BRIDGE;
  delete process.env.TOPICS_EMBEDDED;
  fakeBridge = net.createServer(() => {});
  await new Promise<void>((ok, ko) => { fakeBridge.once("error", ko); fakeBridge.listen(SOCKET, ok); });
  const terminal = await import("../../server/routes/terminal");
  terminal.disconnectBridge();
  _setPtyBridgeSocketPath(SOCKET);
  router = terminal.createTerminalRouter(ctx) as typeof router;
  terminal.setChildAdmissionPreview(() => ({ admit: true, blockedBy: null, firstAgentExempt: false, costCoreUnits: 0.5 }));
  const native = await import("../../server/lib/native-subagents");
  native.configureNativeSubagents({
    route: fakeChatRoute,
    isBusy: () => false,
    getTopicBySessionKey: (sk) => ctx.getTopicBySessionKey(sk),
    saveTopic: (t) => ctx.saveSingleTopic(t),
    loadMessages: (sk) => ctx.loadLocalMessages(sk),
    engineReady: () => true,
    stopOrphanServers: () => {},
  });
}, 30_000);

beforeEach(() => {
  hot = false;
  nodeOnline = true;
  delivery = null;
  runs.length = 0;
  localTurns.length = 0;
  // The parent's own turn is the one open: enough for the heat to hold the next one.
  ceiling = createTurnCeiling(
    { activeSessions: () => [PARENT], loadPerCore: () => null, heat: () => ({ cpuPct: null, busy: hot, atLimit: hot ? "the computer is too hot" : null }) },
    { ...turnCeilingDefaults(8, {}), pollMs: 50, maxWaitMs: 60 * 60_000 },
  );
  setSharedTurnCeiling(ceiling);
});

afterEach(() => {
  ctx.db.run("UPDATE subagents SET state = 'stopped'");
  ceiling.stop();
  setSharedTurnCeiling(null);
});

afterAll(async () => {
  const native = await import("../../server/lib/native-subagents");
  native._resetNativeSubagents();
  const terminal = await import("../../server/routes/terminal");
  terminal.setChildAdmissionPreview(null);
  process.env.TOPICS_DISABLE_PTY_BRIDGE = "1";
  terminal.disconnectBridge();
  _setPtyBridgeSocketPath(null);
  fakeBridge.close();
  delete process.env.TOPICS_DISABLE_PTY_BRIDGE;
  await cleanupTestDataDir(ROOT);
  if (previousStateDir === undefined) delete process.env.TOPICS_DATA_DIR;
  else process.env.TOPICS_DATA_DIR = previousStateDir;
});

describe("SUBAGENT-42 — a child this machine cannot start leaves for a node", () => {
  test("this machine too hot, a node free: the child starts on the node, and the answer says where", async () => {
    hot = true;
    const { status, body } = await spawn({});
    expect(status).toBe(200);
    expect(body.machine).toBe("permanent-node");
    expect(rowOf(body.agentId as string).remote_machine_id).toBe("pc");
    expect(runs).toHaveLength(1);
    expect(localTurns).toEqual([]);
  });

  test("a mandate that names 127.0.0.1 stays in line here, and the answer says what it waits for", async () => {
    hot = true;
    const { status, body } = await spawn({ prompt: "Read http://127.0.0.1:3333/api/health and fix a.txt." });
    expect(status).toBe(200);
    expect(body.machine).toBe("local");
    expect(String(body.waiting)).toContain("waiting its turn");
    expect(String(body.waiting)).toContain("127.0.0.1");
    expect(runs).toEqual([]);
  });

  test("a child already in line moves to a node once one is free", async () => {
    hot = true;
    nodeOnline = false;
    const { body } = await spawn({});
    const id = body.agentId as string;
    expect(body.machine).toBe("local");
    expect(ceiling.queued()).toHaveLength(1);
    nodeOnline = true;
    await until("the move", () => rowOf(id).remote_machine_id === "pc");
    expect(rowOf(id)).toMatchObject({ state: "running", queued_prompt: null, session_key: null });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.text).toContain("Refactor a.txt.");
    expect(ceiling.queued()).toEqual([]);
    // Cooled down, nothing of it opens here any more.
    hot = false;
    await new Promise((r) => setTimeout(r, 300));
    expect(localTurns).toEqual([]);
  }, 30_000);

  test("machine \"local\" never leaves, in line or not", async () => {
    hot = true;
    const { body } = await spawn({ machine: "local" });
    expect(body.machine).toBe("local");
    await new Promise((r) => setTimeout(r, 6_000));
    expect(runs).toEqual([]);
  }, 30_000);

  test("isolation \"worktree\" on a node: its checkout is born there from main, and the branch comes back published on origin", async () => {
    const { status, body } = await spawn({ isolation: "worktree", machine: "node" });
    expect(status).toBe(200);
    expect(body).toMatchObject({ machine: "permanent-node", cwd: null });
    expect(runs[0]!.baseBranch).toBe("main");
    expect(runs[0]!.branchBundle).toBeUndefined();
    const branch = body.branch as string;

    git(NODE_REPO, "checkout", "-q", "-b", "delivered");
    fs.writeFileSync(join(NODE_REPO, "b.txt"), "from the child\n");
    git(NODE_REPO, "add", ".");
    git(NODE_REPO, "commit", "-q", "-m", "child work");
    delivery = { branch: "delivered", bundle: (await bundleBranch(NODE_REPO, "delivered"))! };

    await call(`/${body.agentId}/read`, "GET");
    await until("the run to settle", () => rowOf(body.agentId as string).state === "retired");
    expect(git(ORIGIN, "show", `${branch}:b.txt`)).toBe("from the child");
  }, 30_000);
});
