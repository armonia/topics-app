/**
 * `spawn_agent` at the standard of Claude Code's `Agent` tool, through the
 * real terminal router and a fake PTY bridge that plays the CLI
 * (`helpers/fake-claude-bridge.ts`): the flags a child starts with, one result
 * per turn without the process exiting, the foreground wait, the retirement
 * and the resume, and the limits counted from the database. No `claude`
 * process is ever started.
 * @covers SUBAGENT-08, SUBAGENT-09, SUBAGENT-10, SUBAGENT-11, SUBAGENT-13, SUBAGENT-14, SUBAGENT-15, SUBAGENT-17
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir, installDaemonToken } from "./helpers";
import { startFakeClaudeBridge, type FakeBridge, type FakeChild } from "./helpers/fake-claude-bridge";
import type { SubAgentExitInfo } from "../../server/routes/subagent-exit";
import type { AppContext, Topic } from "../../server/types";
import { newestClaudeId } from "../../server/providers/native/model-catalog";

/** The plain sub-agent default the server resolves: the newest Sonnet served (the floor, offline). */
const PLAIN_SUBAGENT_MODEL = newestClaudeId("sonnet");

/** A machine with room, measured: without one the door holds each parent to 5 (SUBAGENT-15). */
const AMPLE = () => ({ admit: true, blockedBy: null, firstAgentExempt: false, costCoreUnits: 0.5 });

const ROOT = testTmpDir("subagent-std");
const SOCKET_PATH = `${ROOT}/b.sock`;
const PROJECT = `${ROOT}/proj`;
const HOME = `${ROOT}/home`;
let TOKEN = "";
const topicKey = (n: number) => `topic:5a738995-0000-4000-8000-00000000010${n}`;
const SONNET_CHAT = topicKey(1);
const FOREIGN_MODEL_CHAT = topicKey(2);
const MEDIUM_CHAT = topicKey(3);

let bridge: FakeBridge;
let ctx: AppContext;
let router: (req: Request, url: URL, pathname: string, method: string) => Promise<Response | null> | Response | null;
const reports: SubAgentExitInfo[] = [];
/** Every frame the router broadcast: the roster pushes among them. */
const frames: Array<{ type?: string; sessions?: Array<{ id: string; subAgentPhase?: string | null }> }> = [];
const spawned: Array<{ parent: string; agentId: string }> = [];

async function call(path: string, method: string, body?: object): Promise<Response> {
  const url = new URL(`http://h${path}`);
  const res = await router(new Request(url, {
    method,
    headers: { "content-type": "application/json", "x-daemon-token": TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  }), url, url.pathname, method);
  if (!res) throw new Error(`no route for ${method} ${path}`);
  return res;
}
const agents = (parent: string) => `/api/sessions/${encodeURIComponent(parent)}/agents`;

async function until<T>(what: string, probe: () => T | undefined | false | null, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function untilAsync<T>(what: string, probe: () => Promise<T | undefined | false | null>, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const creates = () => bridge.received.filter((m) => m.type === "create");
const argsOf = (agentId: string) => creates().filter((m) => m.id === agentId).at(-1)?.args ?? [];
const flag = (args: string[], name: string) => (args.indexOf(name) >= 0 ? args[args.indexOf(name) + 1] : undefined);
const reportsFor = (agentId: string) => reports.filter((r) => r.childId === agentId);
const rowOf = (agentId: string) => ctx.db.query("SELECT state, turns_reported, ended_at FROM subagents WHERE id = ?").get(agentId) as { state: string; turns_reported: number; ended_at: string | null } | null;
const hasPrompt = (child: FakeChild, text: string) => {
  const file = bridge.transcriptFile(child.cwd, child.sessionId);
  return !!file && fs.existsSync(file) && fs.readFileSync(file, "utf-8").split("\n").some((l) => l.includes('"type":"user"') && l.includes(text));
};
const endTurn = (child: FakeChild, text: string, model = "claude-sonnet-5-5") =>
  bridge.append(child, { type: "assistant", message: { model, role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] } });

async function spawn(parent: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown>; child?: FakeChild }> {
  const before = creates().length;
  // This file tests the CLI child: without the engine wired, the CLI starts only when asked (15/11).
  const res = await call(`${agents(parent)}/spawn`, "POST", { prompt: "Find the call sites of deliverExit.", runtime: "claude-code", ...body });
  const json = await res.json() as Record<string, unknown>;
  if (res.status === 200) spawned.push({ parent, agentId: json.agentId as string });
  else expect(creates().length).toBe(before);
  return { status: res.status, body: json, child: res.status === 200 ? bridge.children.get(json.agentId as string) : undefined };
}

/**
 * The resumed or freshly spawned CLI has drawn its screen and gone quiet. The fake bridge paints once,
 * 5 ms after `created`: on a busy loop that frame is read before the session is on the roster and is
 * dropped, and with no activity on record every retirement is refused as `idle-unknown`. A real TUI
 * keeps painting, so this stamps one frame now that the session is registered.
 */
async function screenDrawn(agentId: string): Promise<void> {
  const { markTerminalActivity } = await import("../../server/routes/terminal-activity");
  const { terminalActivity } = await import("../../server/routes/terminal-state");
  markTerminalActivity(agentId);
  await until("the terminal to go quiet", () => terminalActivity.get(agentId)?.busy === false);
}

function topic(sessionKey: string, model: string | null, provider: string | null = null): void {
  const now = new Date().toISOString();
  ctx.saveSingleTopic({
    id: sessionKey.slice("topic:".length), name: sessionKey, slug: sessionKey.slice(-6), parentId: null, links: [], sessionKey,
    color: "#aabbcc", icon: "chat", createdAt: now, updatedAt: now, archived: false, projectPath: PROJECT,
    ...(model ? { model } : {}), ...(provider ? { provider } : {}),
  } as Topic);
}

function profile(dir: string, file: string, text: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, file), text);
}

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  fs.mkdirSync(PROJECT, { recursive: true });
  profile(join(HOME, ".claude", "agents"), "scout.md", "---\nname: scout\ndescription: Cheap read-only sweep.\nmodel: sonnet\neffort: low\n---\nYou locate things.\n");
  profile(join(HOME, ".claude", "agents"), "verifier.md", "---\nname: verifier\ndescription: Refutes one claim.\neffort: xhigh\n---\nbody\n");
  profile(join(PROJECT, ".claude", "agents"), "verifier.md", "---\nname: verifier\ndescription: The project's verifier.\neffort: high\n---\nbody\n");
  delete process.env.TOPICS_DISABLE_PTY_BRIDGE;
  delete process.env.TOPICS_EMBEDDED;
  TOKEN = installDaemonToken();
  // A path that exists: the bridge is fake, so nothing ever runs it.
  process.env.CLAUDE_BIN = "/bin/echo";
  { const { _resetClaudeBinCache } = await import("../../server/lib/claude-bin"); _resetClaudeBinCache(); }
  bridge = await startFakeClaudeBridge(ROOT, SOCKET_PATH);
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: object) => void }).broadcastToAll = (m) => { frames.push(m as (typeof frames)[number]); };
  topic(SONNET_CHAT, "claude-sonnet-5-5[1m]");
  topic(FOREIGN_MODEL_CHAT, "gpt-5.6-sol", "codex");
  topic(MEDIUM_CHAT, "claude-opus-5[1m]");
  ctx.db.run("UPDATE topics SET effort = 'medium' WHERE session_key = ?", [MEDIUM_CHAT]);
  const terminal = await import("../../server/routes/terminal");
  const childrenMod = await import("../../server/routes/terminal-children");
  const bridgeSocketMod = await import("../../server/routes/terminal-bridge-socket");
  const sharedMod = await import("../../server/routes/terminal-shared");
  terminal.disconnectBridge();
  bridgeSocketMod._setPtyBridgeSocketPath(SOCKET_PATH);
  childrenMod._setAgentProfilesHome(HOME);
  // No tracker unless a test installs one: an earlier file in the same process may have left its own.
  sharedMod._setTerminalTrackerForTests(null);
  terminal.setSubAgentExitHandler((info) => { reports.push(info); });
  router = terminal.createTerminalRouter(ctx) as typeof router;
  terminal.setChildAdmissionPreview(AMPLE);
  await until("the reconcile list", () => bridge.received.some((m) => m.type === "list"), 5_000);
}, 30_000);

// Every child goes at the end of its test: the machine-wide cap counts them all.
afterEach(async () => {
  for (const { parent, agentId } of spawned.splice(0)) {
    if (rowOf(agentId)?.state === "running") await call(`${agents(parent)}/${agentId}/stop`, "POST");
  }
});

afterAll(async () => {
  const terminal = await import("../../server/routes/terminal");
  const childrenMod = await import("../../server/routes/terminal-children");
  const bridgeSocketMod = await import("../../server/routes/terminal-bridge-socket");
  terminal.setSubAgentExitHandler(null);
  childrenMod._setAgentProfilesHome(null);
  process.env.TOPICS_DISABLE_PTY_BRIDGE = "1";
  terminal.disconnectBridge();
  bridgeSocketMod._setPtyBridgeSocketPath(null);
  await bridge?.close();
  delete process.env.CLAUDE_BIN;
  { const { _resetClaudeBinCache } = await import("../../server/lib/claude-bin"); _resetClaudeBinCache(); }
  bridge?.cleanup();
  await cleanupTestDataDir(ROOT);
});

describe("the child starts with the model, profile and effort it was given (SUBAGENT-08, 09, 10)", () => {
  test("a model named by the call reaches the CLI, and the answer says where it came from", async () => {
    const { status, body } = await spawn(SONNET_CHAT, { model: "sonnet" });
    expect(status).toBe(200);
    expect(flag(argsOf(body.agentId as string), "--model")).toBe("sonnet");
    expect(body).toMatchObject({ model: "sonnet", modelSource: "call", cwd: PROJECT, notify: "chat" });
  }, 30_000);

  test("a bare spawn opens plain sonnet, never the [1m] variant", async () => {
    const { body } = await spawn(SONNET_CHAT, {});
    expect(flag(argsOf(body.agentId as string), "--model")).toBe(PLAIN_SUBAGENT_MODEL);
    expect(body.modelSource).toBe("plain");
  }, 30_000);

  test("a chat on a GPT model hands nothing down, and the answer says why", async () => {
    const { body } = await spawn(FOREIGN_MODEL_CHAT, { model: "inherit" });
    expect(argsOf(body.agentId as string)).not.toContain("--model");
    expect(body.modelNote).toBe("default (parent model gpt-5.6-sol is not a Claude model)");
  }, 30_000);

  test("an unknown model is refused before a process starts", async () => {
    const { status, body } = await spawn(SONNET_CHAT, { model: "gpt-5" });
    expect(status).toBe(400);
    expect(body.error).toContain("inherit, sonnet, opus, fable, haiku");
  });

  test("the scout profile is honoured with its own model and effort", async () => {
    const { body } = await spawn(SONNET_CHAT, { agent_type: "scout" });
    const args = argsOf(body.agentId as string);
    expect([flag(args, "--agent"), flag(args, "--model"), flag(args, "--effort")]).toEqual(["scout", "sonnet", "low"]);
    expect(body).toMatchObject({ agentType: "scout", effort: "low" });
  }, 30_000);

  test("an explicit model beats the profile's", async () => {
    const { body } = await spawn(SONNET_CHAT, { agent_type: "scout", model: "opus" });
    expect(flag(argsOf(body.agentId as string), "--model")).toBe("opus");
  }, 30_000);

  test("the project's profile wins over the user's on a name clash", async () => {
    const { body } = await spawn(SONNET_CHAT, { agent_type: "verifier" });
    expect(flag(argsOf(body.agentId as string), "--effort")).toBe("high");
  }, 30_000);

  test("an unknown profile is refused with the names that exist", async () => {
    const { status, body } = await spawn(SONNET_CHAT, { agent_type: "nobody" });
    expect(status).toBe(400);
    expect(body.error).toContain("use one of scout, verifier");
  });

  test("the parent topic's effort override reaches the child", async () => {
    const { body } = await spawn(MEDIUM_CHAT, {});
    const args = argsOf(body.agentId as string);
    expect(flag(args, "--effort")).toBe("medium");
    // Exactly one effort flag: the launch's, not a second one from the topic chain.
    expect(args.filter((a) => a === "--effort").length).toBe(1);
  }, 30_000);
});

describe("one result per turn, without waiting for the process to exit (SUBAGENT-11)", () => {
  test("two turns, two results, the second through send_to_agent; a stop when idle adds nothing", async () => {
    const { body, child } = await spawn(SONNET_CHAT, { name: "foglio-tab", prompt: "Find the call sites of deliverExit." });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    const phase = async () => ((await (await call(agents(SONNET_CHAT), "GET")).json()) as { agents: Array<{ agentId: string; phase: string }> }).agents.find((a) => a.agentId === agentId)?.phase;
    await untilAsync("the working phase", async () => (await phase()) === "working");
    endTurn(child!, "Report: 3 files");
    const [first] = await until("the first result", () => reportsFor(agentId).length > 0 && reportsFor(agentId), 15_000);
    expect(first).toMatchObject({ name: "foglio-tab", turn: 1, model: "claude-sonnet-5-5", outcome: { status: "completed", text: "Report: 3 files", partial: false } });
    expect(rowOf(agentId)).toMatchObject({ state: "running", turns_reported: 1 });
    expect(await phase()).toBe("finished");

    expect((await call(`${agents(SONNET_CHAT)}/${agentId}/send`, "POST", { input: "Now the tests that cover them." })).status).toBe(200);
    await until("the second prompt", () => hasPrompt(child!, "Now the tests"));
    endTurn(child!, "Two tests.");
    await until("the second result", () => reportsFor(agentId).length === 2, 15_000);
    expect(reportsFor(agentId)[1]).toMatchObject({ turn: 2, outcome: { status: "completed", text: "Two tests." } });

    expect((await call(`${agents(SONNET_CHAT)}/${agentId}/stop`, "POST")).status).toBe(200);
    await new Promise((r) => setTimeout(r, 3_000));
    expect(reportsFor(agentId).length).toBe(2);
    expect(rowOf(agentId)?.state).toBe("stopped");
  }, 60_000);

  test("a Reload mid-turn reports the open turn as stopped, and the child can then be retired", async () => {
    const terminal = await import("../../server/routes/terminal");
    const { retireIdleSubAgents } = await import("../../server/lib/subagent-runtime");
    const { body, child } = await spawn(SONNET_CHAT, { name: "reload-mid" });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    bridge.append(child!, { type: "assistant", message: { model: "claude-sonnet-5-5", role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "Mapping the call sites" }, { type: "tool_use", id: "t1", name: "Grep", input: {} }] } });
    const phase = async () => ((await (await call(agents(SONNET_CHAT), "GET")).json()) as { agents: Array<{ agentId: string; phase: string }> }).agents.find((a) => a.agentId === agentId)?.phase;
    await untilAsync("the working phase", async () => (await phase()) === "working");

    expect((await call(`/api/terminal/sessions/${agentId}/reload`, "POST")).status).toBe(200);
    // What the CLI writes when it resumes a conversation cut mid-turn: it does not go on with the turn.
    const resumed = bridge.children.get(agentId)!;
    bridge.append(resumed, { type: "user", isMeta: true, message: { role: "user", content: [{ type: "text", text: "Continue from where you left off." }] } });
    bridge.append(resumed, { type: "assistant", message: { model: "<synthetic>", role: "assistant", stop_reason: "stop_sequence", content: [{ type: "text", text: "No response requested." }] } });

    const [cut] = await until("the reload's result", () => reportsFor(agentId).length > 0 && reportsFor(agentId), 15_000);
    expect(cut).toMatchObject({ name: "reload-mid", turn: 1, outcome: { status: "stopped", partial: true, text: "Mapping the call sites", reason: { code: "reloaded" } } });
    expect(rowOf(agentId)).toMatchObject({ state: "running", turns_reported: 1 });
    await untilAsync("the finished phase", async () => (await phase()) === "finished");
    await new Promise((r) => setTimeout(r, 2_500));
    expect(reportsFor(agentId).length).toBe(1);
    await screenDrawn(agentId);
    expect(retireIdleSubAgents({ now: Date.now() + 16 * 60_000, idleMs: 0 })).toEqual([agentId]);
    expect(rowOf(agentId)?.state).toBe("retired");
  }, 60_000);
});

describe("a child that ends its turn on background work reports once, when that work is done (SUBAGENT-11)", () => {
  test("the promise to report is not a result, and the task notification opens no turn", async () => {
    const { body, child } = await spawn(SONNET_CHAT, { name: "bg-child", prompt: "Run the suite and report." });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Run the suite"));
    bridge.append(child!, { type: "assistant", message: { model: "claude-sonnet-5-5", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_b1", name: "Bash", input: { command: "bun test", run_in_background: true } }] } });
    bridge.append(child!, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_b1", content: "Command running in background with ID: bx1" }] } });
    endTurn(child!, "The suite is running in the background; I will report when it finishes.");
    await new Promise((r) => setTimeout(r, 4_500));
    expect(reportsFor(agentId)).toEqual([]);
    bridge.append(child!, { type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>\n<task-id>bx1</task-id>\n<tool-use-id>toolu_b1</tool-use-id>\n<status>completed</status>\n</task-notification>" } });
    endTurn(child!, "Suite: 412 pass, 0 fail.");
    await until("the result", () => reportsFor(agentId).length > 0, 15_000);
    await new Promise((r) => setTimeout(r, 2_500));
    expect(reportsFor(agentId).map((r) => ({ turn: r.turn, status: r.outcome.status, text: r.outcome.text })))
      .toEqual([{ turn: 1, status: "completed", text: "Suite: 412 pass, 0 fail." }]);
  }, 60_000);
});

describe("a foreground spawn waits for the result (SUBAGENT-13)", () => {
  test("the wait returns the report, and the same turn is not delivered to the chat as well", async () => {
    const { body, child } = await spawn(SONNET_CHAT, { run_in_background: false });
    const agentId = body.agentId as string;
    expect(body.runInBackground).toBe(false);
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    const first = await (await call(`${agents(SONNET_CHAT)}/${agentId}/wait?legMs=200`, "GET")).json();
    expect(first).toEqual({ status: "running", agentId });
    const waiting = call(`${agents(SONNET_CHAT)}/${agentId}/wait?legMs=15000`, "GET");
    endTurn(child!, "Report: 3 files");
    const done = await (await waiting).json() as { status: string; result: { turn: number; status: string; text: string } };
    expect(done.status).toBe("done");
    expect(done.result).toMatchObject({ turn: 1, status: "completed", text: "Report: 3 files" });
    await new Promise((r) => setTimeout(r, 2_500));
    expect(reportsFor(agentId)).toEqual([]);
  }, 60_000);

  test("a call that hands over releases the hold, and the result reaches the chat", async () => {
    const { body, child } = await spawn(SONNET_CHAT, { run_in_background: false });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    expect(await (await call(`${agents(SONNET_CHAT)}/${agentId}/wait?release=1`, "GET")).json()).toEqual({ status: "running", agentId });
    endTurn(child!, "Late report");
    await until("the result in the chat", () => reportsFor(agentId).length > 0, 15_000);
  }, 60_000);

  test("a leg its caller walked away from does not take the result: the release hands it to the chat", async () => {
    const { body, child } = await spawn(SONNET_CHAT, { run_in_background: false });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    // The native turn is stopped mid-leg: its request goes, the route's wait does not know it yet.
    const gone = new AbortController();
    const url = new URL(`http://h${agents(SONNET_CHAT)}/${agentId}/wait?legMs=15000`);
    const orphan = router(new Request(url, { method: "GET", headers: { "x-daemon-token": TOKEN }, signal: gone.signal }), url, url.pathname, "GET");
    await new Promise((r) => setTimeout(r, 100));
    gone.abort();
    endTurn(child!, "Report after the Stop");
    await new Promise((r) => setTimeout(r, 3_000));
    expect(await (await call(`${agents(SONNET_CHAT)}/${agentId}/wait?release=1`, "GET")).json()).toEqual({ status: "running", agentId });
    await until("the result in the chat", () => reportsFor(agentId).length > 0, 15_000);
    expect(reportsFor(agentId)[0]!.outcome).toMatchObject({ status: "completed", text: "Report after the Stop" });
    await orphan;
  }, 60_000);
});

describe("the parent is owed a wake while its child works (SUBAGENT-12)", () => {
  test("owed from the spawn until the chat holds the result", async () => {
    const { subagentWakeOwed, subagentWakeState } = await import("../../server/lib/subagent-runtime");
    const parent = topicKey(4);
    topic(parent, "claude-sonnet-5-5[1m]");
    expect(subagentWakeOwed(parent)).toBe(false);
    expect(subagentWakeState(parent)).toBe("none");
    const { body, child } = await spawn(parent, { name: "owed" });
    const agentId = body.agentId as string;
    expect(subagentWakeOwed(parent)).toBe(true);
    // The goal loop reads this: a working child is running work, not a wake.
    expect(subagentWakeState(parent)).toBe("running");
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    expect(subagentWakeOwed(parent)).toBe(true);
    endTurn(child!, "Report: owed");
    const [report] = await until("the result", () => reportsFor(agentId).length > 0 && reportsFor(agentId), 15_000);
    // Delivered to the wake, not yet in the chat: still owed.
    expect(subagentWakeOwed(parent)).toBe(true);
    expect(subagentWakeState(parent)).toBe("wake-queued");
    report!.settle?.();
    expect(subagentWakeOwed(parent)).toBe(false);
    expect(subagentWakeState(parent)).toBe("none");
  }, 60_000);
});

describe("a finished child is retired, and comes back with --resume (SUBAGENT-14)", () => {
  test("a session tracker still saying «running» does not keep a finished child alive", async () => {
    const terminal = await import("../../server/routes/terminal");
    const sharedMod = await import("../../server/routes/terminal-shared");
    const { retireIdleSubAgents } = await import("../../server/lib/subagent-runtime");
    const { body, child } = await spawn(SONNET_CHAT, { agent_type: "scout", name: "scout-lag" });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    endTurn(child!, "Report: 2 files");
    await until("the result", () => reportsFor(agentId).length === 1, 15_000);
    await screenDrawn(agentId);
    // A tracker that missed the turn end: every other part of it is inert.
    const lagging = new Proxy({}, {
      get: (_t, name) => (name === "getSession" ? () => ({ phase: "running" }) : () => undefined),
    });
    sharedMod._setTerminalTrackerForTests(lagging as Parameters<typeof sharedMod._setTerminalTrackerForTests>[0]);
    try {
      await until("the retirement", () => retireIdleSubAgents({ now: Date.now() + 16 * 60_000, idleMs: 0 }).includes(agentId) || rowOf(agentId)?.state === "retired", 10_000);
      expect(rowOf(agentId)?.state).toBe("retired");
    } finally {
      sharedMod._setTerminalTrackerForTests(null);
    }
  });

  test("idle after its report it is retired without a second result, and send_to_agent resumes it with the same flags", async () => {
    const terminal = await import("../../server/routes/terminal");
    const { retireIdleSubAgents } = await import("../../server/lib/subagent-runtime");
    const { body, child } = await spawn(SONNET_CHAT, { agent_type: "scout", name: "scout-r" });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    endTurn(child!, "Report: 3 files");
    await until("the result", () => reportsFor(agentId).length === 1, 15_000);
    // 15 minutes later, said to the clock instead of waited for.
    await screenDrawn(agentId);
    await until("the retirement", () => retireIdleSubAgents({ now: Date.now() + 16 * 60_000, idleMs: 0 }).includes(agentId) || rowOf(agentId)?.state === "retired", 10_000);
    await until("the PTY gone", () => !terminal.getTerminalSessionById(agentId), 5_000);
    expect(rowOf(agentId)?.state).toBe("retired");
    await new Promise((r) => setTimeout(r, 2_500));
    expect(reportsFor(agentId).length).toBe(1);
    // A retired child holds no slot, and it is still listed, as retired.
    const list = (await (await call(agents(SONNET_CHAT), "GET")).json()) as { agents: Array<{ agentId: string; state: string }> };
    expect(list.agents.find((a) => a.agentId === agentId)?.state).toBe("retired");

    const sessionId = child!.sessionId;
    const resumed = await call(`${agents(SONNET_CHAT)}/${agentId}/send`, "POST", { input: "And the tests?" });
    expect(await resumed.json()).toMatchObject({ ok: true, resumed: true });
    const args = argsOf(agentId);
    expect(flag(args, "--resume")).toBe(sessionId);
    expect([flag(args, "--agent"), flag(args, "--model"), flag(args, "--effort")]).toEqual(["scout", "sonnet", "low"]);
    expect(rowOf(agentId)?.state).toBe("running");
    await until("the resumed input delivered", () => hasPrompt(bridge.children.get(agentId)!, "And the tests?"), 20_000);
  }, 90_000);

  test("a stopped child is resumed from its row after a restart, not refused with 404", async () => {
    const terminal = await import("../../server/routes/terminal");
    const subagentRuntimeMod = await import("../../server/lib/subagent-runtime");
    const { body, child } = await spawn(SONNET_CHAT, { name: "after-restart" });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    expect((await call(`${agents(SONNET_CHAT)}/${agentId}/stop`, "POST")).status).toBe(200);
    await until("the stopped row", () => rowOf(agentId)?.state === "stopped");
    subagentRuntimeMod._forgetSubAgentMemory();
    const res = await call(`${agents(SONNET_CHAT)}/${agentId}/send`, "POST", { input: "Carry on." });
    expect(res.status).toBe(200);
    expect(flag(argsOf(agentId), "--resume")).toBe(child!.sessionId);
  }, 60_000);

  test("a CLI Agent id gets a 404 that says so, and a child ended a day ago answers 410", async () => {
    const res = await call(`${agents(SONNET_CHAT)}/a6a16ed2dbeb2ede4/send`, "POST", { input: "hi" });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toContain("built-in Agent tool");

    const { body, child } = await spawn(SONNET_CHAT, { name: "too-old" });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    await call(`${agents(SONNET_CHAT)}/${agentId}/stop`, "POST");
    ctx.db.run("UPDATE subagents SET ended_at = ? WHERE id = ?", [new Date(Date.now() - 25 * 3_600_000).toISOString(), agentId]);
    const old = await call(`${agents(SONNET_CHAT)}/${agentId}/send`, "POST", { input: "Carry on." });
    expect(old.status).toBe(410);
    expect(((await old.json()) as { error: string }).error).toContain("more than 24 hours ago");
    const list = (await (await call(agents(SONNET_CHAT), "GET")).json()) as { agents: Array<{ agentId: string }> };
    expect(list.agents.some((a) => a.agentId === agentId)).toBe(false);
  }, 60_000);
});

describe("limits counted from the rows (SUBAGENT-15)", () => {
  const seedRunning = (id: string, parent: string) => ctx.db.run(
    "INSERT INTO subagents (id, parent_session_key, name, cwd, created_at) VALUES (?, ?, ?, ?, ?)",
    [id, parent, `held-${id}`, PROJECT, new Date().toISOString()],
  );
  afterEach(() => { ctx.db.run("UPDATE subagents SET state = 'stopped', ended_at = ? WHERE name LIKE 'held-%'", [new Date().toISOString()]); });

  test("no fixed number across the machine: seven live sub-agents under three chats let an eighth start", async () => {
    for (let i = 0; i < 7; i++) seedRunning(`g${i}`, topicKey(4 + (i % 3)));
    const { status } = await spawn(SONNET_CHAT, {});
    expect(status).toBe(200);
  }, 30_000);

  test("the real memory floor decides: no room for a child is a 429 that says so, counting this parent's children", async () => {
    const terminal = await import("../../server/routes/terminal");
    terminal.setChildAdmissionPreview(() => ({ admit: false, blockedBy: "floor", firstAgentExempt: false, costCoreUnits: 0.5, reason: "RAM floor reached" }));
    try {
      const { status, body } = await spawn(SONNET_CHAT, {});
      expect(status).toBe(429);
      expect(body.error).toContain("no memory for another sub-agent");
      expect(body.error).toContain("RAM floor reached");
      expect(body.error).toContain("0 live for this parent");
      // The free-memory quota (net of the cards' reservations) is not a child's cap either.
      terminal.setChildAdmissionPreview(() => ({ admit: false, blockedBy: "memory", firstAgentExempt: false, costCoreUnits: 0.5, costMemGB: 0.1, freeQuotaMemGB: 0, memClause: "quota" }));
      expect((await spawn(SONNET_CHAT, {})).status).toBe(200);
      // The CPU axis is not a child's cap: a busy Mac still lets it start.
      terminal.setChildAdmissionPreview(() => ({ admit: false, blockedBy: "cpu", firstAgentExempt: false, costCoreUnits: 0.5 }));
      expect((await spawn(SONNET_CHAT, {})).status).toBe(200);
    } finally {
      terminal.setChildAdmissionPreview(AMPLE);
    }
  }, 30_000);

  test("no fixed number per chat: the sixth and the twelfth child of one chat start", async () => {
    const parent = topicKey(9);
    topic(parent, "claude-sonnet-5-5[1m]");
    for (let n = 1; n <= 12; n++) {
      const { status, body } = await spawn(parent, {});
      expect({ n, status, error: body.error }).toEqual({ n, status: 200, error: undefined });
    }
  }, 120_000);

  test("no memory, no card running: the real gate refuses the second local child and says why", async () => {
    const terminal = await import("../../server/routes/terminal");
    const { createDispatchResourceBlock } = await import("../../server/services/dispatch-resource-block");
    const { countRunningLocalChildren } = await import("../../server/lib/subagent-store");
    const { harness, shutdownDispatchers } = await import("../../server/services/dispatch-admission-parity-helpers");
    const heldMemory = () => ({ measurable: true, heldGB: 0.5, latestGB: 0.5, coveredMs: 120_000 });
    const { dispatcher } = harness({
      heldMemory,
      isCliRuntime: () => false,
      resourceBlock: createDispatchResourceBlock({ worktreesPath: () => ROOT, readFreeGB: () => 500, heldMemory, isCliRuntime: () => false }),
      liveLocalSubagents: () => countRunningLocalChildren(ctx.db),
    });
    terminal.setChildAdmissionPreview(() => dispatcher.childAdmissionPreview?.() ?? null);
    try {
      // Nothing of ours is running: the first one goes through, as the first card does.
      expect((await spawn(SONNET_CHAT, {})).status).toBe(200);
      const { status, body } = await spawn(SONNET_CHAT, {});
      expect(status).toBe(429);
      expect(body.error).toContain("no memory for another sub-agent");
      expect(body.error).toContain("0.5 GB");
      expect(body.error).toContain("1 live for this parent");
    } finally {
      terminal.setChildAdmissionPreview(AMPLE);
      shutdownDispatchers();
    }
  }, 60_000);

  test("a grandchild of a chat is refused past depth 2", async () => {
    const child = await spawn(SONNET_CHAT, { name: "depth-1" });
    const childKey = child.body.agentId as string;
    const grandchild = await spawn(childKey, { name: "depth-2" });
    expect(grandchild.status).toBe(200);
    const { status, body } = await spawn(grandchild.body.agentId as string, {});
    expect(status).toBe(429);
    expect(body.error).toContain("depth limit (2)");
  }, 60_000);
});

/** The route, the real dispatcher gate and a fake CLI: how many of a burst get in (SUBAGENT-15). */
describe("a burst of sub-agents is held by the memory it will take (SUBAGENT-15)", () => {
  const stopAll = () => ctx.db.run("UPDATE subagents SET state = 'stopped', ended_at = ? WHERE state = 'running'", [new Date().toISOString()]);
  async function forgetBirths(): Promise<void> {
    // Absent before the cure, and these tests must run red there too.
    try { (await import("../../server/lib/subagent-births"))._resetChildBirths(); } catch { /* no reservations yet */ }
  }

  async function onMachine<T>(held: { measurable: boolean; heldGB: number | null }, run: () => Promise<T>): Promise<T> {
    const terminal = await import("../../server/routes/terminal");
    const { createDispatchResourceBlock } = await import("../../server/services/dispatch-resource-block");
    const { countRunningLocalChildren } = await import("../../server/lib/subagent-store");
    const births = await import("../../server/lib/subagent-births").catch(() => null);
    const { harness, shutdownDispatchers } = await import("../../server/services/dispatch-admission-parity-helpers");
    const heldMemory = () => ({ ...held, latestGB: held.heldGB, coveredMs: 120_000 });
    const { dispatcher } = harness({
      heldMemory,
      isCliRuntime: () => false,
      resourceBlock: createDispatchResourceBlock({ worktreesPath: () => ROOT, readFreeGB: () => 500, heldMemory, isCliRuntime: () => false }),
      liveLocalSubagents: () => countRunningLocalChildren(ctx.db),
      newbornSubagents: () => births?.countChildBirths() ?? 0,
    });
    stopAll();
    await forgetBirths();
    terminal.setChildAdmissionPreview(() => dispatcher.childAdmissionPreview?.() ?? null);
    try {
      return await run();
    } finally {
      terminal.setChildAdmissionPreview(AMPLE);
      shutdownDispatchers();
      stopAll();
      await forgetBirths();
    }
  }

  /** `n` spawns asked at once, as a model fans them out. */
  async function burst(parent: string, n: number) {
    const answers = await Promise.all(Array.from({ length: n }, async () => {
      const res = await call(`${agents(parent)}/spawn`, "POST", { prompt: "Find the call sites of deliverExit.", runtime: "claude-code" });
      return { status: res.status, body: await res.json() as { agentId?: string; error?: string } };
    }));
    for (const a of answers) if (a.status === 200) spawned.push({ parent, agentId: a.body.agentId! });
    expect(answers.filter((a) => a.status !== 200 && a.status !== 429)).toEqual([]);
    return { passed: answers.filter((a) => a.status === 200), refused: answers.filter((a) => a.status === 429) };
  }
  const chat = (n: number) => { const key = topicKey(n); topic(key, "claude-sonnet-5-5"); return key; };

  // 1.5 GB floor + 0.5 GB per child: (20 - 1.5) / 0.5 = 37, which is 18.5 GB of the 20 free.
  test("250 asked with 20 GB free: 37 start, the rest are told how much is missing and when to retry", async () => {
    await onMachine({ measurable: true, heldGB: 20 }, async () => {
      const { passed, refused } = await burst(chat(11), 250);
      expect(passed.length).toBe(37);
      expect(refused[0]!.body.error).toMatch(/short by 0\.5 GB: needs 20\.5 GB, has 20\.0 GB/);
      expect(refused[0]!.body.error).toMatch(/Retry in \d+ s/);
    });
  }, 240_000);

  test("100 grandchildren weigh on the same reserve as their parent: 36 start", async () => {
    await onMachine({ measurable: true, heldGB: 20 }, async () => {
      const [child] = (await burst(chat(12), 1)).passed;
      expect((await burst(child!.body.agentId!, 100)).passed.length).toBe(36);
      // The tree has spent the machine: another chat gets nothing either.
      expect((await burst(chat(13), 1)).passed.length).toBe(0);
    });
  }, 240_000);

  test("memory that cannot be measured: 5 per parent, never no brake", async () => {
    await onMachine({ measurable: false, heldGB: null }, async () => {
      const { passed, refused } = await burst(chat(14), 60);
      expect(passed.length).toBe(5);
      expect(refused[0]!.body.error).toContain("cannot be measured");
    });
  }, 240_000);

  test("10 asked with 1 GB free: only the first-seat child starts", async () => {
    await onMachine({ measurable: true, heldGB: 1 }, async () => {
      expect((await burst(chat(15), 10)).passed.length).toBe(1);
    });
  }, 120_000);
});

describe("the roster, the transcript reads and the slots of a live child (SUBAGENT-11, 14, 15, 16)", () => {
  const phaseOf = (agentId: string, f: (typeof frames)[number]) =>
    f.type === "terminal:sessions" ? f.sessions?.find((s) => s.id === agentId)?.subAgentPhase ?? undefined : undefined;

  test("send_to_agent on a finished child pushes its working phase at once, not at its next report", async () => {
    const { body, child } = await spawn(SONNET_CHAT, { name: "steered" });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    endTurn(child!, "Report: 1 file");
    await until("the first result", () => reportsFor(agentId).length === 1, 15_000);
    await until("the finished phase pushed", () => frames.some((f) => phaseOf(agentId, f) === "finished"));
    const mark = frames.length;
    expect((await call(`${agents(SONNET_CHAT)}/${agentId}/send`, "POST", { input: "Now the tests." })).status).toBe(200);
    expect(frames.slice(mark).map((f) => phaseOf(agentId, f)).filter(Boolean).at(-1)).toBe("working");
  }, 60_000);

  test("an explicit inherit without a profile opens its child on Sonnet, whatever the chat runs on", async () => {
    const { registerProvider, removeProvider } = await import("../../server/providers");
    registerProvider({ type: "claude", apiKey: "test-key", model: "claude-sonnet-5-5" } as never);
    try {
      const parent = topicKey(7);
      topic(parent, null, "claude");
      const { status, body } = await spawn(parent, { model: "inherit" });
      expect(status).toBe(200);
      expect(flag(argsOf(body.agentId as string), "--model")).toBe(PLAIN_SUBAGENT_MODEL);
      expect(body).toMatchObject({ model: PLAIN_SUBAGENT_MODEL, modelSource: "plain" });
      expect(body.modelNote).toBeUndefined();
    } finally {
      removeProvider("claude");
    }
  }, 30_000);

  test("a working child's transcript is read from where the last look stopped, never whole at every tick", async () => {
    const { body, child } = await spawn(SONNET_CHAT, { name: "long-turn" });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    const transcript = `${child!.sessionId}.jsonl`;
    const readFile = spyOn(fs.promises, "readFile");
    let wholeReads: unknown[][] = [];
    try {
      for (let i = 0; i < 3; i++) {
        bridge.append(child!, { type: "assistant", message: { model: "claude-sonnet-5-5", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: `g${i}`, name: "Grep", input: {} }] } });
        bridge.append(child!, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `g${i}`, content: "x".repeat(4_000) }] } });
        await new Promise((r) => setTimeout(r, 2_300));
      }
      endTurn(child!, "Report: long turn");
      await until("the result", () => reportsFor(agentId).length === 1, 15_000);
      wholeReads = readFile.mock.calls.filter(([p]) => String(p).endsWith(transcript));
    } finally {
      readFile.mockRestore();
    }
    expect(reportsFor(agentId)[0]).toMatchObject({ turn: 1, model: "claude-sonnet-5-5", outcome: { status: "completed", text: "Report: long turn" } });
    expect(wholeReads).toEqual([]);
  }, 60_000);

  test("a record written in two pieces, and a transcript replaced by another file, are read right", async () => {
    const { body, child } = await spawn(SONNET_CHAT, { name: "pieces" });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    const file = bridge.transcriptFile(child!.cwd, child!.sessionId)!;
    const end = (text: string) => JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5-5", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] } }) + "\n";
    const half = Math.floor(end("Report: in two pieces").length / 2);
    fs.appendFileSync(file, end("Report: in two pieces").slice(0, half));
    await new Promise((r) => setTimeout(r, 2_300));
    expect(reportsFor(agentId)).toEqual([]);
    fs.appendFileSync(file, end("Report: in two pieces").slice(half));
    await until("the first result", () => reportsFor(agentId).length === 1, 15_000);
    expect(reportsFor(agentId)[0]!.outcome).toMatchObject({ status: "completed", text: "Report: in two pieces" });

    // Another file under the same name: what it holds is read from its top.
    const prompt = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n";
    fs.writeFileSync(`${file}.next`, prompt("First.") + end("One.") + prompt("Second.") + end("Report: after the swap"));
    fs.renameSync(`${file}.next`, file);
    await until("the second result", () => reportsFor(agentId).length === 2, 15_000);
    expect(reportsFor(agentId)[1]).toMatchObject({ turn: 2, outcome: { status: "completed", text: "Report: after the swap" } });
  }, 60_000);

  test("a child whose seeding a restart cut is reported undelivered, then retired: it holds no slot forever", async () => {
    const terminal = await import("../../server/routes/terminal");
    const subagentRuntimeMod = await import("../../server/lib/subagent-runtime");
    const { retireIdleSubAgents } = await import("../../server/lib/subagent-runtime");
    bridge.nextAcceptFromEnter = 99;
    let spawnedChild: Awaited<ReturnType<typeof spawn>>;
    try {
      spawnedChild = await spawn(SONNET_CHAT, { name: "never-seeded" });
    } finally {
      bridge.nextAcceptFromEnter = 1;
    }
    const agentId = spawnedChild.body.agentId as string;
    // The server restarts two minutes after the spawn, with the prompt never arrived.
    subagentRuntimeMod._forgetSubAgentMemory();
    ctx.db.run("UPDATE subagents SET created_at = ? WHERE id = ?", [new Date(Date.now() - 2 * 60_000).toISOString(), agentId]);
    await until("the undelivered report", () => reportsFor(agentId).some((r) => r.outcome.status === "undelivered"), 15_000);
    expect(rowOf(agentId)).toMatchObject({ state: "running", turns_reported: 0 });
    await screenDrawn(agentId);
    await until("the retirement", () => retireIdleSubAgents({ now: Date.now() + 16 * 60_000, idleMs: 0 }).includes(agentId) || rowOf(agentId)?.state === "retired", 15_000);
    expect(rowOf(agentId)?.state).toBe("retired");
  }, 60_000);

  test("a foreground spawn holds its parent's own clock until its result is collected", async () => {
    const { awaitsForegroundChild } = await import("../../server/lib/subagent-runtime");
    const parent = topicKey(8);
    topic(parent, "claude-sonnet-5-5[1m]");
    expect(awaitsForegroundChild(parent)).toBe(false);
    const { body, child } = await spawn(parent, { run_in_background: false });
    const agentId = body.agentId as string;
    expect(awaitsForegroundChild(parent)).toBe(true);
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    const waiting = call(`${agents(parent)}/${agentId}/wait?legMs=15000`, "GET");
    endTurn(child!, "Report: foreground");
    expect(((await (await waiting).json()) as { status: string }).status).toBe("done");
    expect(awaitsForegroundChild(parent)).toBe(false);
  }, 60_000);

  test("a retirement the park gates refuse writes nothing to the row", async () => {
    const terminal = await import("../../server/routes/terminal");
    const { retireIdleSubAgents } = await import("../../server/lib/subagent-runtime");
    const { body, child } = await spawn(SONNET_CHAT, { name: "refused-park" });
    const agentId = body.agentId as string;
    await until("the prompt record", () => hasPrompt(child!, "Find the call sites"));
    endTurn(child!, "Report: done");
    await until("the result", () => reportsFor(agentId).length === 1, 15_000);
    await screenDrawn(agentId);
    ctx.db.run("CREATE TABLE state_writes (id TEXT, state TEXT)");
    ctx.db.run("CREATE TRIGGER log_state_writes AFTER UPDATE OF state ON subagents BEGIN INSERT INTO state_writes VALUES (NEW.id, NEW.state); END");
    try {
      // An hour after the report by the clock, but its PTY spoke seconds ago: the idle gate says no.
      expect(retireIdleSubAgents({ now: Date.now() + 60 * 60_000, idleMs: 30 * 60_000 })).not.toContain(agentId);
      expect(rowOf(agentId)?.state).toBe("running");
      expect(ctx.db.query("SELECT state FROM state_writes WHERE id = ?").all(agentId)).toEqual([]);
    } finally {
      ctx.db.run("DROP TRIGGER log_state_writes");
      ctx.db.run("DROP TABLE state_writes");
    }
  }, 60_000);
});
