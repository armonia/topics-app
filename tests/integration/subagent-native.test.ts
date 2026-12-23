/**
 * `spawn_agent` on the Topics engine (openspec/changes/subagent-nativi), through
 * the real terminal router and database. The chat route is a fake that plays
 * the engine's turn: it writes the child's answer into the child's chat and
 * deposits the turn's end, the two things a real native turn leaves behind.
 * A fake PTY bridge is there only to prove that no CLI starts, and that
 * `runtime: "claude-code"` still starts one.
 * @covers SUBAGENT-08, SUBAGENT-11, SUBAGENT-12, SUBAGENT-14, SUBAGENT-15, SUBAGENT-18, SUBAGENT-19, SUBAGENT-21, SUBAGENT-22, CHAT-NTOOL-03
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir, installDaemonToken } from "./helpers";
import { startFakeClaudeBridge, type FakeBridge } from "./helpers/fake-claude-bridge";
import type { SubAgentExitInfo } from "../../server/routes/subagent-exit";
import type { AppContext, Topic } from "../../server/types";
import { CLAUDE_NEWEST } from "../../shared/claude-model-id";

const ROOT = testTmpDir("subagent-native");
const SOCKET_PATH = `${ROOT}/b.sock`;
const PROJECT = `${ROOT}/proj`;
const HOME = `${ROOT}/home`;
let TOKEN = "";
const PARENT = "topic:7c1e0a55";
const OTHER_PARENT = "topic:7c1e0a66";

let bridge: FakeBridge;
let ctx: AppContext;
let router: (req: Request, url: URL, pathname: string, method: string) => Promise<Response | null> | Response | null;
const reports: SubAgentExitInfo[] = [];
const spawned: Array<{ parent: string; agentId: string }> = [];

/** What the fake engine was asked, and the turns it is holding open. */
const turns: Array<{ sessionKey: string; text: string }> = [];
const open = new Map<string, () => void>();
/** The turn each chat has open, by the user row it answers: what the real route names it. */
const openTurnIds = new Map<string, string>();
/** `hold`: the next turn stays open until it is aborted. `fail`: the route answers 503. */
let mode: "answer" | "hold" | "fail" = "answer";

async function fakeChatRoute(req: Request, _url: URL, pathname: string): Promise<Response | null> {
  const { recordTurnEnd, recordTurnStart } = await import("../../server/providers/turn-end-registry");
  const body = await req.json() as { sessionKey: string; messages?: Array<{ content: string }>; cause?: string ; clientMessageId?: string };
  const sessionKey = body.sessionKey;
  if (pathname === "/api/chat/abort") {
    const close = open.get(sessionKey);
    if (!close) return Response.json({ ok: false, reason: "no_active_stream" });
    recordTurnEnd(sessionKey, { end: "cancelled", cause: "user", turnId: openTurnIds.get(sessionKey) });
    close();
    return Response.json({ ok: true });
  }
  if (pathname !== "/api/chat") return null;
  const text = body.messages?.at(-1)?.content ?? "";
  turns.push({ sessionKey, text });
  if (mode === "fail") return Response.json({ error: "Questa chat è legata al motore di Topics, che non è connesso." }, { status: 503 });
  const turnId = ctx.appendLocalMessage(sessionKey, "user", text).id;
  openTurnIds.set(sessionKey, turnId);
  // The driven turn is known by the key it sent; a person's message by its author.
  recordTurnStart(sessionKey, turnId, { byPerson: false, key: body.clientMessageId ?? null });
  const holding = mode === "hold";
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const finish = () => { open.delete(sessionKey); controller.close(); };
      if (holding) {
        ctx.appendLocalMessage(sessionKey, "assistant", "half a sentence");
        // Released by the test, the held turn ends like the engine ends one: with its end recorded.
        open.set(sessionKey, () => { recordTurnEnd(sessionKey, { end: "end_turn", turnId }); finish(); });
        return;
      }
      ctx.appendLocalMessage(sessionKey, "assistant", `done: ${text}`);
      recordTurnEnd(sessionKey, { end: "end_turn", turnId });
      queueMicrotask(finish);
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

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

async function until<T>(what: string, probe: () => T | undefined | false | null, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const creates = () => bridge.received.filter((m) => m.type === "create");
const reportsFor = (agentId: string) => reports.filter((r) => r.childId === agentId);
const rowOf = (agentId: string) => ctx.db.query("SELECT state, runtime, session_key, turns_reported, tools FROM subagents WHERE id = ?").get(agentId) as
  { state: string; runtime: string; session_key: string | null; turns_reported: number; tools: string | null } | null;

async function spawn(parent: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await call(`${agents(parent)}/spawn`, "POST", { prompt: "Find the call sites of deliverExit.", ...body });
  const json = await res.json() as Record<string, unknown>;
  if (res.status === 200) spawned.push({ parent, agentId: json.agentId as string });
  return { status: res.status, body: json };
}

/**
 * A CLI child from before the engine existed: no reason on record, so it moves
 * to the engine when resumed. A child whose call asks for `claude-code` today
 * stays where it was asked to run.
 */
async function legacyCliChild(name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const { body } = await spawn(PARENT, { runtime: "claude-code", name, ...extra });
  const id = body.agentId as string;
  ctx.db.run("UPDATE subagents SET runtime_reason = NULL WHERE id = ?", [id]);
  return id;
}

function topic(sessionKey: string, model: string | null): void {
  const now = new Date().toISOString();
  ctx.saveSingleTopic({
    id: `${sessionKey.slice("topic:".length)}-0000-4000-8000-000000000001`, name: sessionKey, slug: sessionKey.slice(-6), parentId: null, links: [],
    sessionKey, color: "#aabbcc", icon: "chat", createdAt: now, updatedAt: now, archived: false, projectPath: PROJECT,
    ...(model ? { model } : {}),
  } as Topic);
}

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  fs.mkdirSync(PROJECT, { recursive: true });
  fs.mkdirSync(join(HOME, ".claude", "agents"), { recursive: true });
  fs.writeFileSync(join(HOME, ".claude", "agents", "scout.md"),
    "---\nname: scout\ndescription: Cheap read-only sweep.\nmodel: sonnet\neffort: low\ntools: Read, Grep, Glob, mcp__topics__list_agents\n---\nYou locate things and judge nothing.\n");
  delete process.env.TOPICS_DISABLE_PTY_BRIDGE;
  delete process.env.TOPICS_EMBEDDED;
  TOKEN = installDaemonToken();
  process.env.CLAUDE_BIN = "/bin/echo";
  { const { _resetClaudeBinCache } = await import("../../server/lib/claude-bin"); _resetClaudeBinCache(); }
  bridge = await startFakeClaudeBridge(ROOT, SOCKET_PATH);
  ctx = await createTestAppContext();
  topic(PARENT, "claude-sonnet-5-5[1m]");
  topic(OTHER_PARENT, null);
  const terminal = await import("../../server/routes/terminal");
  const childrenMod = await import("../../server/routes/terminal-children");
  const bridgeSocketMod = await import("../../server/routes/terminal-bridge-socket");
  const sharedMod = await import("../../server/routes/terminal-shared");
  terminal.disconnectBridge();
  bridgeSocketMod._setPtyBridgeSocketPath(SOCKET_PATH);
  childrenMod._setAgentProfilesHome(HOME);
  sharedMod._setTerminalTrackerForTests(null);
  terminal.setSubAgentExitHandler((info) => { reports.push(info); info.settle?.(); });
  router = terminal.createTerminalRouter(ctx) as typeof router;
  // A machine with room, measured: without one the door holds each parent to 5 (SUBAGENT-15).
  terminal.setChildAdmissionPreview(() => ({ admit: true, blockedBy: null, firstAgentExempt: false, costCoreUnits: 0.5 }));
  const native = await import("../../server/lib/native-subagents");
  native.configureNativeSubagents({
    route: fakeChatRoute,
    isBusy: (sk) => open.has(sk),
    getTopicBySessionKey: (sk) => ctx.getTopicBySessionKey(sk),
    saveTopic: (t) => ctx.saveSingleTopic(t),
    loadMessages: (sk) => ctx.loadLocalMessages(sk),
    engineReady: () => true,
    stopOrphanServers: (sk) => { orphanSweeps.push(sk); },
  });
  await until("the reconcile list", () => bridge.received.some((m) => m.type === "list"), 5_000);
}, 30_000);

const orphanSweeps: string[] = [];
afterEach(async () => {
  orphanSweeps.length = 0;
  mode = "answer";
  for (const close of [...open.values()]) close();
  for (const { parent, agentId } of spawned.splice(0)) {
    if (rowOf(agentId)?.state === "running") await call(`${agents(parent)}/${agentId}/stop`, "POST");
  }
});

afterAll(async () => {
  const native = await import("../../server/lib/native-subagents");
  native._resetNativeSubagents();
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

describe("a child is a chat on the Topics engine, not a CLI (SUBAGENT-18)", () => {
  test("no runtime asked: a chat pinned to the engine, on the parent's model and project, and no PTY", async () => {
    const before = creates().length;
    const { status, body } = await spawn(PARENT, { name: "finder" });
    expect(status).toBe(200);
    expect(body).toMatchObject({ runtime: "topics", model: CLAUDE_NEWEST.sonnet, modelSource: "plain", notify: "chat" });
    expect(creates().length).toBe(before);
    const child = ctx.getTopicBySessionKey(body.sessionKey as string);
    expect(child).toMatchObject({ provider: "topics", model: CLAUDE_NEWEST.sonnet, projectPath: PROJECT, name: "finder" });
    // The sidebar nests it under the parent from this projection (read back from the DB).
    expect(child?.subagentOf).toBe(PARENT);
    expect(rowOf(body.agentId as string)).toMatchObject({ runtime: "topics", session_key: body.sessionKey });
    // The prompt went to the child's chat, through the chat route.
    // The turn starts after the spawn answers (the route is async): wait for it, do not race it.
    const first = await until("the first turn", () => turns.find((t) => t.sessionKey === body.sessionKey));
    expect(first).toEqual({ sessionKey: body.sessionKey as string, text: "Find the call sites of deliverExit." });
  });

  test("a turn that ends on its own closes the child's wake=false servers", async () => {
    const { body } = await spawn(PARENT, { name: "server-owner" });
    await until("the report", () => reportsFor(body.agentId as string)[0]);
    expect(orphanSweeps).toEqual([body.sessionKey as string]);
  });

  test("the turn's end is one result for the parent, from the child's chat, and the slot is freed", async () => {
    const { body } = await spawn(PARENT, { name: "reporter" });
    const id = body.agentId as string;
    const report = await until("the report", () => reportsFor(id)[0]);
    expect(report).toMatchObject({ parentSessionKey: PARENT, name: "reporter", turn: 1, outcome: { status: "completed", partial: false, text: "done: Find the call sites of deliverExit." } });
    expect(rowOf(id)).toMatchObject({ state: "retired", turns_reported: 1 });
    // Its result reached the parent: the child leaves the view, as the Agent tool's children do.
    expect(ctx.getTopicBySessionKey(body.sessionKey as string)?.archived).toBe(true);
  });

  test("send_to_agent is the chat's next turn, reported as turn 2", async () => {
    const { body } = await spawn(PARENT, {});
    const id = body.agentId as string;
    await until("turn 1", () => reportsFor(id)[0]);
    const res = await call(`${agents(PARENT)}/${id}/send`, "POST", { input: "and the callers of those" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, resumed: true });
    const second = await until("turn 2", () => reportsFor(id)[1]);
    expect(second).toMatchObject({ turn: 2, outcome: { status: "completed", text: "done: and the callers of those" } });
  });

  test("read_agent reads the child's chat", async () => {
    const { body } = await spawn(PARENT, {});
    const id = body.agentId as string;
    await until("the report", () => reportsFor(id)[0]);
    const read = await (await call(`${agents(PARENT)}/${id}/read`, "GET")).json() as { events: Array<{ text?: string }>; source: string; nextOffset: number };
    expect(read.source).toBe("chat");
    expect(read.events.map((e) => e.text)).toEqual(["done: Find the call sites of deliverExit."]);
    const again = await (await call(`${agents(PARENT)}/${id}/read?since=${read.nextOffset}`, "GET")).json() as { events: unknown[] };
    expect(again.events).toEqual([]);
  });

  test("a route that refuses the turn is a failed result that says why", async () => {
    mode = "fail";
    const { body } = await spawn(PARENT, {});
    const report = await until("the report", () => reportsFor(body.agentId as string)[0]);
    expect(report.outcome).toMatchObject({ status: "failed", reason: { code: "api-error" } });
    expect((report.outcome.reason as { detail: string }).detail).toContain("503");
  });

  test("runtime: claude-code still starts the CLI", async () => {
    const before = creates().length;
    const { status, body } = await spawn(PARENT, { runtime: "claude-code" });
    expect(status).toBe(200);
    expect(body.runtime).toBe("claude-code");
    await until("the create frame", () => creates().length > before);
    expect(rowOf(body.agentId as string)?.runtime).toBe("claude-code");
  });

  // 15/11: 69 children had been sent to a CLI only because their cwd was not a
  // project. Written to again, one comes back on the engine in its parent's
  // project, told where its folder is, never as a CLI nobody asked for.
  test("a CLI child of a folder outside any project comes back on the engine, with the folder as its first line", async () => {
    const outside = testTmpDir("subagent-native-outside");
    fs.mkdirSync(outside, { recursive: true });
    const id = await legacyCliChild("fuori-progetto", { cwd: outside });
    ctx.db.run("UPDATE subagents SET runtime_reason = 'fallback' WHERE id = ?", [id]);
    await call(`${agents(PARENT)}/${id}/stop`, "POST");
    ctx.db.run("UPDATE subagents SET state = 'stopped', claude_session_id = ? WHERE id = ?", ["00000000-0000-4000-8000-0000000000cc", id]);
    const before = creates().length;
    const res = await call(`${agents(PARENT)}/${id}/send`, "POST", { input: "carry on" });
    expect(res.status).toBe(200);
    const sent = await res.json() as Record<string, unknown>;
    expect(sent).toMatchObject({ ok: true, resumed: true, runtime: "topics" });
    expect(creates().length).toBe(before);
    const turn = await until("the migrated turn", () => turns.find((t) => t.sessionKey === sent.sessionKey));
    expect(turn.text.startsWith(`Your parent asked you to work in ${outside}.`)).toBe(true);
  });

  // 04/10: pop-demo kept writing to "arte-tappa-1", born on the CLI, and every
  // resume reopened a Claude Code. Now it comes back native, same id.
  test("a stopped CLI child, written to again, comes back on the engine with its task, not with --resume", async () => {
    const id = await legacyCliChild("arte-tappa-1");
    await call(`${agents(PARENT)}/${id}/stop`, "POST");
    ctx.db.run("UPDATE subagents SET state = 'stopped', claude_session_id = ? WHERE id = ?", ["00000000-0000-4000-8000-0000000000aa", id]);
    const before = creates().length;
    const res = await call(`${agents(PARENT)}/${id}/send`, "POST", { input: "now the bastion" });
    expect(res.status).toBe(200);
    const sent = await res.json() as Record<string, unknown>;
    expect(sent).toMatchObject({ ok: true, resumed: true, runtime: "topics" });
    expect(creates().length).toBe(before);
    expect(rowOf(id)).toMatchObject({ runtime: "topics", session_key: sent.sessionKey });
    const turn = await until("the migrated turn", () => turns.find((t) => t.sessionKey === sent.sessionKey));
    expect(turn.text).toContain("«arte-tappa-1»");
    expect(turn.text.toLowerCase()).toContain("find the call sites of deliverexit.");
    expect(turn.text.endsWith("now the bastion")).toBe(true);
    expect(await until("its result", () => reportsFor(id).find((r) => r.outcome.status === "completed"))).toBeTruthy();
  });

  // Review of 05/10: the migration replaced the row, so the numbering restarted
  // at a turn the dedup had already delivered and every native result was lost.
  test("a migrated child keeps counting its turns: the native ones reach the parent as the next turns", async () => {
    const id = await legacyCliChild("repro-a");
    await call(`${agents(PARENT)}/${id}/stop`, "POST");
    ctx.db.run("UPDATE subagents SET state = 'stopped', claude_session_id = ? WHERE id = ?", ["00000000-0000-4000-8000-0000000000bb", id]);
    // The stop's own report settles first, as in real life.
    // The fake CLI writes no transcript: its stop is an `undelivered` turn 1,
    // which by design does not consume the turn (`pendingTallyTurns`).
    await until("the stop report", () => reportsFor(id)[0], 6_000);
    const before = reportsFor(id).length;
    const reported = rowOf(id)!.turns_reported;
    const res = await call(`${agents(PARENT)}/${id}/send`, "POST", { input: "now the bastion" });
    const sent = await res.json() as Record<string, unknown>;
    expect(sent).toMatchObject({ ok: true, runtime: "topics" });
    const next = await until("the native turn's result", () => reportsFor(id)[before]);
    expect(next).toMatchObject({ turn: reported + 1, outcome: { status: "completed", text: "done: " + (turns.find((t) => t.sessionKey === sent.sessionKey)?.text ?? "") } });
    const res2 = await call(`${agents(PARENT)}/${id}/send`, "POST", { input: "and the walls" });
    expect(res2.status).toBe(200);
    const after = await until("the second native result", () => reportsFor(id)[before + 1]);
    expect(after).toMatchObject({ turn: reported + 2, outcome: { status: "completed", text: "done: and the walls" } });
    expect(rowOf(id)?.turns_reported).toBe(reported + 2);
  }, 20_000);

  test("a CLI child whose turn 1 was reported, stopped, then resumed natively: turns 2 and 3", async () => {
    const id = await legacyCliChild("repro-b");
    // The transcript watch reports the CLI's turn 1; `reportNativeChildTurn` is the same call.
    const rt = await import("../../server/lib/subagent-runtime");
    rt.reportNativeChildTurn({ id, name: "repro-b", cwd: PROJECT, parentSessionKey: PARENT }, 1, { status: "completed", partial: false, text: "CLI turn 1 done" }, null);
    expect(reportsFor(id).length).toBe(1);
    await call(`${agents(PARENT)}/${id}/stop`, "POST");
    ctx.db.run("UPDATE subagents SET claude_session_id = ? WHERE id = ?", ["00000000-0000-4000-8000-0000000000cc", id]);
    // The stop's report settles (the fake CLI has no transcript, so it says
    // `undelivered`, a key of its own that consumes no turn).
    await new Promise((r) => setTimeout(r, 3_000));
    const turnsOf = () => reportsFor(id).filter((r) => r.outcome.status !== "undelivered");
    const res = await call(`${agents(PARENT)}/${id}/send`, "POST", { input: "follow up" });
    expect(await res.json()).toMatchObject({ ok: true, runtime: "topics" });
    await until("turn 2", () => turnsOf()[1]);
    const res2 = await call(`${agents(PARENT)}/${id}/send`, "POST", { input: "second follow up" });
    expect(res2.status).toBe(200);
    await until("turn 3", () => turnsOf()[2]);
    expect(turnsOf().map((r) => [r.turn, r.outcome.status])).toEqual([[1, "completed"], [2, "completed"], [3, "completed"]]);
    expect(turnsOf()[2]!.outcome.text).toBe("done: second follow up");
    expect(rowOf(id)).toMatchObject({ runtime: "topics", turns_reported: 3 });
  }, 30_000);

  test("a child born on the CLI because its call asked for it resumes on the CLI", async () => {
    const { body } = await spawn(PARENT, { runtime: "claude-code", name: "asked-cli" });
    const id = body.agentId as string;
    await call(`${agents(PARENT)}/${id}/stop`, "POST");
    ctx.db.run("UPDATE subagents SET state = 'stopped', claude_session_id = ? WHERE id = ?", ["00000000-0000-4000-8000-0000000000dd", id]);
    const before = creates().length;
    const res = await call(`${agents(PARENT)}/${id}/send`, "POST", { input: "go on" });
    expect(res.status).toBe(200);
    const sent = await res.json() as Record<string, unknown>;
    expect(sent).toMatchObject({ ok: true, resumed: true });
    expect(sent.runtime).toBeUndefined();
    await until("the CLI's create frame", () => creates().length > before);
    expect(rowOf(id)?.runtime).toBe("claude-code");
  });

  test("after a restart, send_to_agent inside the adoption minute: the cut turn is lost, the new one is its own", async () => {
    const { body } = await spawn(PARENT, { name: "repro-c" });
    const id = body.agentId as string;
    const sk = body.sessionKey as string;
    await until("turn 1", () => reportsFor(id)[0]);
    // The process died during turn 2: the row is still `running`, nothing in
    // this process drives it, and the turn ends it knew are gone with it. Its
    // message is in the chat, and its start was written down when its stream
    // opened (`recordTurnStarted`): that is what makes it a turn.
    ctx.db.run("UPDATE subagents SET state = 'running', ended_at = NULL WHERE id = ?", [id]);
    await new Promise((r) => setTimeout(r, 5));
    const cut = ctx.appendLocalMessage(sk, "user", "turn 2, cut by the restart") as { id: string };
    const { recordTurnStarted } = await import("../../server/lib/subagent-store");
    recordTurnStarted(ctx.db as never, id, cut.id);
    const { resetTurnEndRegistry } = await import("../../server/providers/turn-end-registry");
    resetTurnEndRegistry();
    const native = await import("../../server/lib/native-subagents");
    const adopting = native.adoptNativeChildrenAtBoot({ waitMs: 3_000, pollMs: 50 });
    mode = "hold";
    const res = await call(`${agents(PARENT)}/${id}/send`, "POST", { input: "turn after restart" });
    expect(res.status).toBe(200);
    await until("turn open", () => open.has(sk));
    open.get(sk)!();
    await adopting;
    await until("turn 3", () => reportsFor(id)[2]);
    await new Promise((r) => setTimeout(r, 500));
    expect(reportsFor(id).map((r) => [r.turn, r.outcome.status])).toEqual([[1, "completed"], [2, "lost"], [3, "completed"]]);
  }, 20_000);

  test("depth 2: a child that delegated in background stays open, and its wake turn carries the result to the root", async () => {
    mode = "hold";
    const child = await spawn(OTHER_PARENT, { name: "repro-d-child" });
    const childId = child.body.agentId as string;
    const childSk = child.body.sessionKey as string;
    await until("child turn open", () => open.has(childSk));
    // During its turn the child calls spawn_agent (background) for a grandchild.
    const grand = await spawn(childSk, { name: "repro-d-grand" });
    expect(grand.status).toBe(200);
    const grandSk = grand.body.sessionKey as string;
    await until("grand turn open", () => open.has(grandSk));
    // The child ends its turn ("delegated, the result will wake me").
    open.get(childSk)!();
    await until("child's turn 1", () => reportsFor(childId)[0]);
    // Not done: still running, still in view, so its wake is allowed.
    expect(rowOf(childId)?.state).toBe("running");
    const { stoppedSubagentChat, wakeVerdict } = await import("../../server/lib/wake-adoption");
    const childTopic = ctx.getTopicBySessionKey(childSk)!;
    expect(wakeVerdict({ id: childTopic.id, archived: childTopic.archived }, () => false, (tid) => stoppedSubagentChat(ctx.db, tid))).toBe("adopt");
    // The grandchild finishes: its result goes to the child chat, which wakes.
    open.get(grandSk)!();
    const g = await until("grand's report", () => reportsFor(grand.body.agentId as string)[0]);
    expect(g.parentSessionKey).toBe(childSk);
    mode = "answer";
    const url = new URL("http://localhost/api/chat");
    const wake = await fakeChatRoute(new Request(url, { method: "POST", body: JSON.stringify({ sessionKey: childSk, messages: [{ content: "the grandchild's result" }] }) }), url, "/api/chat");
    const reader = wake!.body!.getReader();
    while (!(await reader.read()).done) { /* drain */ }
    // That wake turn, driven by nobody here, reaches the root as turn 2.
    const second = await until("child's turn 2", () => reportsFor(childId)[1]);
    expect(second).toMatchObject({ parentSessionKey: OTHER_PARENT, turn: 2, outcome: { status: "completed", text: "done: the grandchild's result" } });
    expect(rowOf(childId)?.state).toBe("retired");
    expect(ctx.getTopicBySessionKey(childSk)?.archived).toBe(true);
  }, 20_000);

  test("a read-only profile CLI child, resumed natively, keeps its profile", async () => {
    const id = await legacyCliChild("repro-e", { agent_type: "scout" });
    await call(`${agents(PARENT)}/${id}/stop`, "POST");
    ctx.db.run("UPDATE subagents SET state = 'stopped', claude_session_id = ? WHERE id = ?", ["00000000-0000-4000-8000-0000000000ee", id]);
    const res = await call(`${agents(PARENT)}/${id}/send`, "POST", { input: "go on" });
    const sent = await res.json() as Record<string, unknown>;
    expect(sent.runtime).toBe("topics");
    const { nativeSubagentToolPolicy, toolAllowedByPolicy } = await import("../../server/lib/subagent-tool-policy");
    const policy = nativeSubagentToolPolicy(sent.sessionKey as string);
    expect(toolAllowedByPolicy(policy, "read_file")).toBe(true);
    expect(toolAllowedByPolicy(policy, "bash")).toBe(false);
    expect(toolAllowedByPolicy(policy, "write_file")).toBe(false);
    const t = ctx.getTopicById(ctx.getTopicBySessionKey(sent.sessionKey as string)!.id);
    expect(t?.systemPrompt).toBe("You locate things and judge nothing.");
  }, 20_000);

  test("a child a person engaged with stays in view when its turn ends", async () => {
    mode = "hold";
    const { body } = await spawn(PARENT, { name: "engaged" });
    const id = body.agentId as string;
    await until("the turn open", () => open.has(body.sessionKey as string));
    const { markSubagentEngaged } = await import("../../server/lib/subagent-store");
    markSubagentEngaged(ctx.db, id);
    open.get(body.sessionKey as string)!();
    await until("the report", () => reportsFor(id)[0]);
    expect(rowOf(id)?.state).toBe("retired");
    expect(ctx.getTopicBySessionKey(body.sessionKey as string)?.archived).toBe(false);
  });

  // 04/10: retired children's tabs stayed open because this list reported
  // them as parked, and a click reopened Claude Code.
  test("a retired sub-agent is not in the parked list a project tab would revive", async () => {
    const insert = ctx.db.prepare(
      "INSERT INTO terminal_sessions (id, name, cwd, command, type, created_at, status, parent_session_key) VALUES (?, ?, ?, 'claude', 'claude-code', ?, 'dormant', ?)",
    );
    const now = new Date().toISOString();
    insert.run("dormant-person-0001", "mine", PROJECT, now, null);
    insert.run("dormant-child-0001", "retired child", PROJECT, now, PARENT);
    const res = await call(`/api/terminal/sessions/dormant?cwd=${encodeURIComponent(PROJECT)}`, "GET");
    const ids = (await res.json() as Array<{ id: string }>).map((r) => r.id);
    expect(ids).toContain("dormant-person-0001");
    expect(ids).not.toContain("dormant-child-0001");
    ctx.db.run("DELETE FROM terminal_sessions WHERE id IN ('dormant-person-0001', 'dormant-child-0001')");
  });

  test("an unknown runtime is refused", async () => {
    const { status } = await spawn(PARENT, { runtime: "codex" });
    expect(status).toBe(400);
  });
});

describe("a profile shapes the child's chat (SUBAGENT-09 on the engine)", () => {
  test("its instructions become the system prompt, its tools the engine's names", async () => {
    const { body } = await spawn(PARENT, { agent_type: "scout" });
    expect(body).toMatchObject({ agentType: "scout", model: CLAUDE_NEWEST.sonnet, effort: "low" });
    const child = ctx.getTopicById(ctx.getTopicBySessionKey(body.sessionKey as string)!.id);
    expect(child?.systemPrompt).toBe("You locate things and judge nothing.");
    expect(JSON.parse(rowOf(body.agentId as string)!.tools!)).toEqual(["read_file", "grep", "glob", "list_agents"]);
    const { nativeSubagentToolPolicy, toolAllowedByPolicy } = await import("../../server/lib/subagent-tool-policy");
    const policy = nativeSubagentToolPolicy(body.sessionKey as string);
    expect(toolAllowedByPolicy(policy, "read_file")).toBe(true);
    expect(toolAllowedByPolicy(policy, "bash")).toBe(false);
  });
});

describe("stopping (SUBAGENT-11, 14)", () => {
  test("stop_agent mid-turn: the turn ends `stopped` by the parent, the chat is archived, and it wakes nobody", async () => {
    mode = "hold";
    const { body } = await spawn(PARENT, {});
    const id = body.agentId as string;
    await until("the turn open", () => open.has(body.sessionKey as string));
    const res = await call(`${agents(PARENT)}/${id}/stop`, "POST");
    expect(res.status).toBe(200);
    const report = await until("the report", () => reportsFor(id)[0]);
    expect(report).toMatchObject({ stoppedByParent: true, outcome: { status: "stopped", partial: true, text: "half a sentence", reason: { code: "stopped-by-parent" } } });
    expect(rowOf(id)?.state).toBe("stopped");
    expect(ctx.getTopicBySessionKey(body.sessionKey as string)?.archived).toBe(true);
  });

  test("a person's Stop on the parent stops the native children working for it", async () => {
    mode = "hold";
    const { body } = await spawn(PARENT, {});
    const id = body.agentId as string;
    await until("the turn open", () => open.has(body.sessionKey as string));
    const { stopNativeChildrenOf } = await import("../../server/lib/native-subagents");
    expect(await stopNativeChildrenOf(PARENT)).toBe(1);
    const report = await until("the report", () => reportsFor(id)[0]);
    expect(report.outcome.status).toBe("stopped");
    expect(rowOf(id)?.state).toBe("stopped");
    // Interrupted, not dismissed: the chat stays where the person can read it.
    expect(ctx.getTopicBySessionKey(body.sessionKey as string)?.archived).toBe(false);
  });

  test("while a child works, the parent's goal sees background work (no «Objective still open»)", async () => {
    mode = "hold";
    const { body } = await spawn(OTHER_PARENT, {});
    await until("the turn open", () => open.has(body.sessionKey as string));
    const { subagentWakeState } = await import("../../server/lib/subagent-runtime");
    expect(subagentWakeState(OTHER_PARENT)).toBe("running");
  });
});

describe("depth 2: a child delegates once, a grandchild does not (SUBAGENT-15, CHAT-NTOOL-03)", () => {
  test("child → grandchild is allowed, grandchild → great-grandchild is refused and sees no delegation tools", async () => {
    const child = await spawn(OTHER_PARENT, { name: "child" });
    await until("child's turn", () => reportsFor(child.body.agentId as string)[0]);
    const grand = await spawn(child.body.sessionKey as string, { name: "grandchild" });
    expect(grand.status).toBe(200);
    await until("grandchild's turn", () => reportsFor(grand.body.agentId as string)[0]);
    const great = await spawn(grand.body.sessionKey as string, { name: "great" });
    expect(great.status).toBe(429);
    expect(String(great.body.error)).toContain("depth limit (2)");
    const { nativeSubagentToolPolicy, toolAllowedByPolicy } = await import("../../server/lib/subagent-tool-policy");
    expect(toolAllowedByPolicy(nativeSubagentToolPolicy(child.body.sessionKey as string), "spawn_agent")).toBe(true);
    expect(toolAllowedByPolicy(nativeSubagentToolPolicy(grand.body.sessionKey as string), "spawn_agent")).toBe(false);
  });

  test("native children working do not cap their chat: the sixth and the twelfth start", async () => {
    mode = "hold";
    for (let n = 1; n <= 12; n++) expect((await spawn(OTHER_PARENT, { name: `working ${n}` })).status).toBe(200);
  }, 60_000);
});
