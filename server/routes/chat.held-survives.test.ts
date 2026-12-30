/**
 * A MESSAGE ANSWERED WITH "I HAVE IT" IS STILL THERE AFTER A KILLED SERVER,
 * through the real chat route: a restart is a new router over the same
 * database and the same held file, with everything in memory forgotten.
 * @covers CHAT-QUEUE-10, TURN-CEILING-01
 */
import { chatRequest } from "../lib/chat-request-test-support";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { heldTurnFile } from "../boot/turn-ceiling-wiring";
import { _forgetHeldTurns, restoreHeldTurns, setHeldTurnStore } from "../lib/turn-ceiling-door";
import { openSteerTarget, resetTurnSteer } from "../lib/turn-steer";
import { continueProject } from "../services/project-pause";
import { openPauseWithLimit } from "../../tests/helpers/paused-project";
import { fireProjectResumed, resetHeldForTests } from "../services/turn-gate";
import { projectIdOfFolder } from "../usage/project-folders";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";

const ROOT = testTmpDir("chat-held-survives");
let ctx: AppContext;
let chat: ReturnType<typeof createChatRouter>;
let engineUp = true;
let turnsStarted = 0;
let seq = 0;
const handlers: StreamHandler[] = [];

function router(): ReturnType<typeof createChatRouter> {
  const provider = {
    name: "topics",
    capabilities: new Set(["streaming"]),
    contextStrategy: "history-aware",
    get connected() { return engineUp; },
    registerStreamHandler: (_sk: string, _rid: string | undefined, h: StreamHandler) => { handlers.push(h); },
    unregisterStreamHandler: () => {},
    sendChat: () => { turnsStarted++; return new Promise<{ runId?: string }>(() => {}); },
    defaultModel: () => "fake-model",
    abort: async () => {},
    start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;
  return createChatRouter(ctx, {
    resolveProvider: () => provider,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null,
    getProjectIdForTopic: () => null, getWorkspaceProjects: () => [], autoBindProject: () => {},
    watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: `${ROOT}/ws`,
    heldRetryMs: 5,
  } as never);
}

/** The process is killed and started again: only the disk is left. */
function restart(): void {
  resetHeldForTests();
  _forgetHeldTurns();
  resetTurnSteer();
  for (const sk of ctx.activeStreams.keys()) ctx.turnLedger?.set(sk, "route", false);
  ctx.activeStreams.clear();
  handlers.length = 0;
  turnsStarted = 0;
  chat = router();
  restoreHeldTurns();
}

beforeAll(async () => {
  setupTestDataDir(`${ROOT}/data`);
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
  setHeldTurnStore(heldTurnFile(`${ROOT}/held.json`));
  chat = router();
});
beforeEach(() => { engineUp = true; turnsStarted = 0; resetHeldForTests(); resetTurnSteer(); });
afterAll(async () => {
  for (const h of handlers.splice(0)) h.onDone({ result: "", turnEnd: { end: "end_turn" } });
  await Bun.sleep(80);
  setHeldTurnStore(null);
  cleanupTestDataDir(ROOT);
});

function newChat(paused = false): { sessionKey: string; projectId: string } {
  const name = `h${++seq}`;
  const folder = `${ROOT}/proj-${name}`;
  const now = new Date().toISOString();
  const sessionKey = `topic:${name}`;
  ctx.saveSingleTopic({
    id: `t-${name}`, name, slug: name, parentId: null, links: [], sessionKey, color: "#5865f2", icon: "MessageSquare",
    createdAt: now, updatedAt: now, archived: false, provider: "topics", projectPath: folder,
  } as Topic);
  const projectId = projectIdOfFolder(ctx.db as never, folder);
  if (paused) openPauseWithLimit(ctx.db as never, projectId, 999);
  return { sessionKey, projectId };
}

async function post(sessionKey: string, content: string, extra: Record<string, unknown> = {}): Promise<Response> {
  const url = new URL("http://topics.test/api/chat");
  const req = chatRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }], ...extra }),
  });
  const resp = (await chat(req, url, url.pathname, "POST"))!;
  if (resp.status === 200) resp.body?.cancel().catch(() => {});
  return resp;
}

const rows = (sessionKey: string, text: string) =>
  ctx.loadLocalMessages(sessionKey).filter((m) => m.role === "user" && m.content === text).length;
const until = async (done: () => boolean) => { for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(20); };
function goOn(projectId: string): void {
  continueProject(ctx.db as never, projectId, 999);
  fireProjectResumed(projectId);
}

describe("a message the server said it has", () => {
  test("held by a pause with no key, the server killed with its turn started: one row", async () => {
    const { sessionKey, projectId } = newChat(true);
    expect((await post(sessionKey, "PAUSED-NO-KEY", { fromAgent: true })).status).toBe(202);
    goOn(projectId);
    await until(() => turnsStarted === 1);
    expect(rows(sessionKey, "PAUSED-NO-KEY")).toBe(1);
    restart();
    await Bun.sleep(400);
    expect(rows(sessionKey, "PAUSED-NO-KEY")).toBe(1);
  });

  test("steered, the server killed before the turn read it: sent at the next start", async () => {
    const { sessionKey } = newChat();
    expect((await post(sessionKey, "first")).status).toBe(200);
    openSteerTarget(sessionKey);
    expect((await post(sessionKey, "STEERED", { steer: true })).status).toBe(202);
    expect(rows(sessionKey, "STEERED")).toBe(0);
    restart();
    await until(() => rows(sessionKey, "STEERED") === 1 && turnsStarted === 1);
    expect(rows(sessionKey, "STEERED")).toBe(1);
    expect(turnsStarted).toBe(1);
  });

  test("the engine stays away through more tries than a minute holds: still delivered", async () => {
    const { sessionKey, projectId } = newChat(true);
    expect((await post(sessionKey, "ENGINE-AWAY", { fromAgent: true })).status).toBe(202);
    engineUp = false;
    goOn(projectId);
    // Twelve quick tries, then slow ones: well past both.
    await Bun.sleep(600);
    expect(turnsStarted).toBe(0);
    engineUp = true;
    await until(() => turnsStarted === 1);
    expect(turnsStarted).toBe(1);
    expect(rows(sessionKey, "ENGINE-AWAY")).toBe(1);
  }, 20_000);

  test("a line the disk refuses is not answered with 'I have it'", async () => {
    const { sessionKey } = newChat();
    expect((await post(sessionKey, "first")).status).toBe(200);
    ctx.db.run("ALTER TABLE waiting_messages RENAME TO waiting_messages_off");
    try {
      const resp = await post(sessionKey, "NOT-WRITTEN", { deliverWhenIdle: true });
      expect(resp.status).toBe(503);
      expect(await resp.json()).toMatchObject({ code: "waiting_not_saved" });
    } finally {
      ctx.db.run("ALTER TABLE waiting_messages_off RENAME TO waiting_messages");
    }
  });
});
