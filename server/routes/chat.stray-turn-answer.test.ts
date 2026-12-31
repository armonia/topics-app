/**
 * THE ANSWER OF A TURN CLOSED FROM OUTSIDE REACHES ITS ROW (card b0fb391e).
 *
 * The cases of 18/12: a native turn's row closed from outside
 * (`closed-outside`) while the turn ran on in its own process, last block a
 * successful tool, `content` empty. The turn went on, called its tools, wrote
 * its final text and ended with no server following it. The next message
 * adopted it: the model had the answer in its context, the chat never showed
 * it, and no later row carried it.
 *
 * Real pieces: the AI broker daemon (isolated socket and store), the real
 * turn host (the Rust binary), two `NativeProvider`s (the server that left the turn and the
 * one after), the real `POST /api/chat` and the real `GET /api/history` the
 * client reads. Only the model is fake.
 *
 * @covers CHAT-PERSIST-03
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopOwnAiBridges, testBridgeSocket } from "../../scripts/stray-ai-bridges";
import { startFakeAnthropic, installFakeAnthropic, type FakeAnthropic } from "../../tests/e2e/helpers/fake-anthropic-api";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, ContentBlock, Topic } from "../types";

const ROOT = testTmpDir("chat-stray-turn-answer");
const SOCK = testBridgeSocket("stray-answer");
const envKeys = ["TOPICS_AI_BRIDGE_SOCKET", "TOPICS_DATA_DIR", "TOPICS_AI_BRIDGE", "HOME", "TOPICS_CREDENTIALS_KEYCHAIN", "TOPICS_NATIVE_DETACHED", "ANTHROPIC_BASE_URL"] as const;
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const brokerDir = mkdtempSync(join(tmpdir(), "stray-answer-broker-"));
const home = mkdtempSync(join(tmpdir(), "stray-answer-home-"));
const ws = mkdtempSync(join(tmpdir(), "stray-answer-ws-"));
writeFileSync(join(ws, "marker.txt"), "MARKER\n");
process.env.TOPICS_AI_BRIDGE_SOCKET = SOCK;
process.env.TOPICS_DATA_DIR = brokerDir;
process.env.TOPICS_AI_BRIDGE = "1";
process.env.HOME = home;
process.env.TOPICS_CREDENTIALS_KEYCHAIN = "0";
delete process.env.TOPICS_NATIVE_DETACHED;
delete process.env.ANTHROPIC_BASE_URL;

const { __resetAiBridgeClientForTests, getAiBridgeClient } = await import("../../scripts/lib/bridge/ai-bridge-client");
const { NativeProvider } = await import("../providers/native/provider");
const { brokerIdFor } = await import("../providers/native/detached-turn");
const { createChatRouter } = await import("./chat");
const { createHistoryRouter } = await import("./history");
const { createTopicsRouter } = await import("./topics");
const { createEditRouter } = await import("./edit");
const { registerProvider, removeProvider } = await import("../providers");
const { listNativeCommands } = await import("../lib/native-command-registry");

const ANSWER_ONE = "The marker file says MARKER.";
const ANSWER_TWO = "Both files checked: all good.";
const readMarker = { name: "read_file", input: { path: "marker.txt" } };

let ctx: AppContext;
let fake: FakeAnthropic;
let undoFake: () => void;

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
  fake = await startFakeAnthropic({
    // The turn the server leaves: tools, then the final text, written with nobody following.
    "stray-one": [{ text: "Let me look.", tools: [readMarker] }, { text: ANSWER_ONE, holdMs: 300 }],
    "stray-two": [{ text: "Let me look.", tools: [readMarker] }, { tools: [readMarker], holdMs: 300 }, { text: ANSWER_TWO }],
    "stray-stopped": [{ text: "Let me look.", tools: [readMarker] }, { text: "Not for you.", holdMs: 300 }],
    next: [{ text: "Next answer." }],
    // Two rounds, the second stopped while its command runs.
    "stop-in-command": [
      { text: "First. ", tools: [readMarker] },
      { text: "Second. ", tools: [{ name: "bash", input: { command: "sleep 30" } }] },
    ],
    edited: [{ text: "Edited answer." }],
    refused: [{ failFirst: { status: 400, times: 999, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "THE-REQUEST-IS-BROKEN" } }) } }],
    "signed-out": [{ requireToken: "none-has-this" }],
    dying: [{ textPieces: 200, pieceMs: 100 }],
  });
  undoFake = installFakeAnthropic(home, fake.baseUrl);
});

afterAll(async () => {
  __resetAiBridgeClientForTests();
  await stopOwnAiBridges();
  undoFake?.();
  await fake?.close();
  for (const d of [brokerDir, home, ws]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* gone */ } }
  for (const key of envKeys) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  cleanupTestDataDir(ROOT);
});

const until = async (pred: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
};
const cfg = () => ({ type: "native" as const, defaultWorkspace: ws, model: "claude-sonnet-5-5" });
const brokerSession = async (sk: string) => (await getAiBridgeClient().list()).find((x) => x.id === brokerIdFor(sk));

function topic(tid: string): string {
  const now = new Date().toISOString();
  ctx.saveSingleTopic({ id: tid, name: tid, slug: tid, parentId: null, links: [], sessionKey: `topic:${tid}`, color: "#aabbcc", icon: "chat", createdAt: now, updatedAt: now, archived: false, provider: "topics", projectPath: ws } as Topic);
  return `topic:${tid}`;
}

const toolBlock = (id: string): ContentBlock => ({ kind: "tool", toolCall: { id, name: "read_file", status: "success", arguments: { path: "marker.txt" } } } as unknown as ContentBlock);

/**
 * What the chat held when the turn was closed from outside: the person's row,
 * then the turn's row with its reasoning and tool and no text, closed with
 * `endReason`. Then the turn itself starts in its own process, and its server
 * goes away once the first tool ran: the turn goes on with nobody following.
 */
async function leaveTurnClosedFromOutside(sk: string, scen: string, endReason: string): Promise<string> {
  ctx.appendLocalMessage(sk, "user", `SCEN:${scen}`);
  ctx.appendLocalMessage(sk, "assistant", "");
  const rowId = (ctx.db.query("SELECT id FROM messages WHERE session_key = ? AND role = 'assistant' ORDER BY sort_order DESC LIMIT 1").get(sk) as { id: string }).id;
  ctx.updateLastMessage(sk, { content: "", blocks: [{ kind: "thinking", text: "let me look" } as ContentBlock, toolBlock("tu_1")] }, { rowId });
  ctx.db.run("UPDATE messages SET partial = 0, streamed_at = NULL, end_reason = ? WHERE id = ?", [endReason, rowId]);
  await new Promise((r) => setTimeout(r, 5));
  const before = new NativeProvider(cfg());
  let sawTool = false;
  const handler: StreamHandler = {
    onTextDelta: () => {}, onToolStart: () => { sawTool = true; }, onToolResult: () => {},
    onDone: () => {}, onError: () => {}, onAborted: () => {},
  };
  void before.sendChat(sk, `SCEN:${scen}`, handler);
  await until(() => sawTool);
  before.stop();
  __resetAiBridgeClientForTests();
  await until(async () => (await brokerSession(sk))?.alive === false);
  return rowId;
}

const chatRouter = (provider: AIProvider) => createChatRouter(ctx, {
  resolveProvider: () => provider, resolveProviderByName: () => provider,
  detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null, getProjectIdForTopic: () => null,
  getWorkspaceProjects: () => [], autoBindProject: () => {}, watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
  browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: ws,
} as never);

/** The next message, through the real route, on a server that never followed the turn. */
async function nextMessage(sk: string): Promise<void> {
  const after = new NativeProvider(cfg());
  try {
    const chat = chatRouter(after as unknown as AIProvider);
    const url = new URL("http://topics.test/api/chat");
    const resp = (await chat(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionKey: sk, messages: [{ role: "user", content: "SCEN:next" }] }) }), url, url.pathname, "POST"))!;
    expect(resp.status).toBe(200);
    await new Response(resp.body).text();
  } finally {
    after.stop();
    __resetAiBridgeClientForTests();
  }
}

/** The session's assistant messages as the client reads them. */
async function history(sk: string) {
  const router = createHistoryRouter(ctx, {
    matchHistoryRoute: (p) => (p.startsWith("/api/history/") ? decodeURIComponent(p.slice("/api/history/".length)) : null),
    providerForSessionKey: () => null as unknown as AIProvider,
  });
  const path = `/api/history/${encodeURIComponent(sk)}`;
  const url = new URL(`http://topics.test${path}?limit=40`);
  const body = (await (await router(new Request(url, { method: "GET" }), url, path, "GET"))!.json()) as { messages: Array<{ id: string; role: string; content: string; blocks?: ContentBlock[] }> };
  return body.messages.filter((m) => m.role === "assistant");
}

const textsOf = (blocks: ContentBlock[] | undefined) => (blocks ?? []).filter((b) => b.kind === "text").map((b) => (b as { text: string }).text);

function expectAnswered(m: { content: string; blocks?: ContentBlock[] } | undefined, text: string) {
  expect(m?.content).toBe(text);
  expect(textsOf(m?.blocks)).toEqual([text]);
  expect(m?.blocks?.at(-1)).toEqual({ kind: "text", text });
  expect((m?.blocks ?? []).some((b) => b.kind === "tool")).toBe(true);
}

describe("a native turn closed from outside, then tools and its final text, adopted by the next message", () => {
  test("one more round: the final text is on the turn's own row, in content, blocks and the history the client reads", async () => {
    const sk = topic("stray-one");
    const rowId = await leaveTurnClosedFromOutside(sk, "stray-one", "closed-outside");
    await nextMessage(sk);
    const rows = await history(sk);
    expectAnswered(rows.find((m) => m.id === rowId), ANSWER_ONE);
    expectAnswered(ctx.getMessageById(rowId) ?? undefined, ANSWER_ONE);
    // Written once, on that row: the next turn's row carries its own answer only.
    expect(rows.filter((m) => m.content.includes(ANSWER_ONE))).toHaveLength(1);
    expect(rows.at(-1)?.content).toBe("Next answer.");
    expect(ctx.getMessageById(rowId)?.endReason).toBe("closed-outside");
  }, 60_000);

  test("two more rounds of tools, then text: the text lands once, after the tools", async () => {
    const sk = topic("stray-two");
    const rowId = await leaveTurnClosedFromOutside(sk, "stray-two", "cut-by-restart");
    await nextMessage(sk);
    const rows = await history(sk);
    expectAnswered(rows.find((m) => m.id === rowId), ANSWER_TWO);
    expect(rows.filter((m) => m.content.includes(ANSWER_TWO))).toHaveLength(1);
  }, 60_000);

  test("a row the person stopped is not answered for them", async () => {
    const sk = topic("stray-stopped");
    const rowId = await leaveTurnClosedFromOutside(sk, "stray-stopped", "stopped");
    await nextMessage(sk);
    expect(ctx.getMessageById(rowId)?.content ?? "").toBe("");
  }, 60_000);
});

const post = (path: string, body: unknown): [Request, URL, string, string] => {
  const url = new URL(`http://topics.test${path}`);
  return [new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), url, url.pathname, "POST"];
};

describe("the routes of a chat, on the real turn host", () => {
  test("a Stop while the second round's command runs: what was said is on the row once", async () => {
    const sk = topic("stop-in-command");
    // The Stop route finds the provider in the registry.
    const provider = registerProvider(cfg());
    try {
      ctx.db.run("UPDATE topics SET provider = ? WHERE session_key = ?", [provider.name, sk]);
      const chat = chatRouter(provider);
      const resp = (await chat(...post("/api/chat", { sessionKey: sk, messages: [{ role: "user", content: "SCEN:stop-in-command" }] })))!;
      expect(resp.status).toBe(200);
      const drained = new Response(resp.body).text().catch(() => "");
      const running = () => ctx.activeStreams.get(sk)?.content === "First. Second. " && fake.requests.filter((r) => r.scen === "stop-in-command").length === 2;
      await until(running);
      await until(() => listNativeCommands().some((c) => c.sessionKey === sk && c.command.includes("sleep 30")));
      const rowId = ctx.activeStreams.get(sk)!.messageId!;
      const stop = (await createTopicsRouter(ctx)(...post("/api/chat/abort", { sessionKey: sk })))!;
      expect(await stop.json()).toMatchObject({ ok: true });
      await drained;
      // The host's own end (the command's result, then `aborted`) comes after the Stop closed the row.
      await until(async () => !(await brokerSession(sk))?.alive);
      await new Promise((r) => setTimeout(r, 300));
      const row = ctx.getMessageById(rowId)!;
      expect(row.content).toBe("First. Second. ");
      expect(textsOf(row.blocks)).toEqual(["First. ", "Second. "]);
    } finally {
      removeProvider(provider.name);
      __resetAiBridgeClientForTests();
    }
  }, 60_000);

  test("an edited message is answered by the turn host, with no tools and no cache written for a next turn", async () => {
    const sk = topic("edited");
    ctx.appendLocalMessage(sk, "user", "before the edit");
    ctx.appendLocalMessage(sk, "assistant", "old answer");
    const provider = new NativeProvider(cfg());
    const said: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => { said.push(a.map(String).join(" ")); };
    try {
      const first = ctx.loadLocalMessages(sk).find((m) => m.role === "user")!;
      const edit = createEditRouter(ctx, { resolveProvider: () => provider as unknown as AIProvider, updateUnreadCount: () => {} });
      const resp = (await edit(...post(`/api/messages/${first.id}/edit`, { content: "SCEN:edited" })))!;
      expect(resp.status).toBe(200);
      expect(await resp.text()).toContain("Edited answer.");
    } finally {
      console.log = log;
      provider.stop();
      __resetAiBridgeClientForTests();
    }
    expect((await history(sk)).at(-1)?.content).toBe("Edited answer.");
    // Where it ran: the broker started a turn host for it.
    expect(said.some((l) => l.includes("native:chat-reply:") && l.includes("turn host"))).toBe(true);
    const { body } = fake.requests.find((r) => r.scen === "edited")!;
    expect(body.tools).toBeUndefined();
    expect((body.system as Array<{ cache_control?: unknown }>).at(-1)?.cache_control).toEqual({ type: "ephemeral", ttl: "5m" });
    expect(JSON.stringify(body.messages)).not.toContain("cache_control");
  }, 60_000);

  test("an edited message whose turn host does not start fails with the reason, not with an empty answer", async () => {
    const sk = topic("edited-no-host");
    ctx.appendLocalMessage(sk, "user", "before the edit");
    const provider = new NativeProvider(cfg());
    const bin = process.env.TOPICS_TURN_HOST_BIN;
    process.env.TOPICS_TURN_HOST_BIN = join(ws, "no-such-turn-host");
    try {
      const first = ctx.loadLocalMessages(sk).find((m) => m.role === "user")!;
      const edit = createEditRouter(ctx, { resolveProvider: () => provider as unknown as AIProvider, updateUnreadCount: () => {} });
      const resp = (await edit(...post(`/api/messages/${first.id}/edit`, { content: "SCEN:edited" })))!;
      expect(resp.status).toBe(502);
      expect(await resp.text()).toContain("no-such-turn-host");
    } finally {
      if (bin === undefined) delete process.env.TOPICS_TURN_HOST_BIN; else process.env.TOPICS_TURN_HOST_BIN = bin;
      provider.stop();
      __resetAiBridgeClientForTests();
    }
  }, 60_000);

  /** Ends the turn host that serves the chat replies, once it is answering. */
  const killHostOnceAnswering = async () => {
    await until(() => fake.requests.some((r) => r.scen === "dying"));
    await new Promise((r) => setTimeout(r, 400));
    const pids = (await getAiBridgeClient().list()).filter((x) => x.id.startsWith("native:chat-reply:") && x.alive).map((x) => x.pid);
    expect(pids.length).toBeGreaterThan(0);
    for (const pid of pids) process.kill(pid!, "SIGKILL");
  };

  for (const [scen, reason] of [["refused", "THE-REQUEST-IS-BROKEN"], ["signed-out", "API 401"], ["dying", "ended without finishing"]] as const) {
    for (const how of ["edit", "regenerate", "fallback"] as const) {
      test(`${how}, ${scen}: the person gets the reason, no answer is saved and the old rows stay as they were`, async () => {
        const sk = topic(`${how}-${scen}`);
        const provider = new NativeProvider(cfg());
        fake.requests.length = 0;
        try {
          if (how !== "fallback") {
            ctx.appendLocalMessage(sk, "user", `SCEN:${scen}`);
            ctx.appendLocalMessage(sk, "assistant", "old answer");
          }
          const before = ctx.loadLocalMessages(sk);
          const edit = createEditRouter(ctx, { resolveProvider: () => provider as unknown as AIProvider, updateUnreadCount: () => {} });
          // The path without streaming: the same provider, which says it cannot stream.
          const plain = new Proxy(provider, { get: (t, k) => {
            if (k === "capabilities") return new Set<string>();
            const v = Reflect.get(t, k, t) as unknown;
            return typeof v === "function" ? v.bind(t) : v;
          } }) as unknown as AIProvider;
          const asked = how === "edit" ? edit(...post(`/api/messages/${before[0]!.id}/edit`, { content: `SCEN:${scen}` }))
            : how === "regenerate" ? edit(...post(`/api/messages/${before[1]!.id}/regenerate`, {}))
            : chatRouter(plain)(...post("/api/chat", { sessionKey: sk, messages: [{ role: "user", content: `SCEN:${scen}` }] }));
          if (scen === "dying") await killHostOnceAnswering();
          const resp = (await asked)!;
          expect(resp.status).toBe(502);
          expect(((await resp.json()) as { error: string }).error).toContain(reason);
          const all = ctx.db.query("SELECT id, role, content FROM messages WHERE session_key = ?").all(sk) as Array<{ id: string; role: string; content: string }>;
          expect(all.filter((m) => m.role === "assistant")).toHaveLength(how === "fallback" ? 0 : 1);
          for (const m of before) expect(ctx.getMessageById(m.id)).toMatchObject({ role: m.role, content: m.content });
          // A regenerate that fails leaves the old answer on screen.
          if (how === "regenerate") expect((await history(sk)).at(-1)?.content).toBe("old answer");
        } finally {
          provider.stop();
          __resetAiBridgeClientForTests();
        }
      }, 60_000);
    }
  }
});
