/**
 * A TURN AN AUTOMATIC WAKE OPENED PUTS NO QUESTION ON SCREEN.
 *
 * Measured on a real chat: a sub-agent's result woke the session, the woken turn
 * called `ask_user_question`, and the question stayed on screen in a chat nobody
 * was looking at. The turn stayed open for hours and every `send_chat_message`
 * from another agent answered 409 `stream_in_flight` until someone aborted by
 * hand.
 *
 * Driven through the real doors: `POST /api/chat` with the body the sub-agent
 * wake builds (`subagentResults`), the real `ask-user` leg of the permission
 * router, the real abort route, and a second `POST /api/chat` from an agent to
 * see whether the session is free. Only the provider is fake: its turn does what
 * a provider does when the model asks (announces the tool, fires the panel, then
 * calls the leg) and ends the turn with whatever the leg answered.
 *
 * @covers SUBAGENT-33
 */
import { chatRequest } from "../lib/chat-request-test-support";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setupTestDataDir, createTestAppContext, testTmpDir } from "../../tests/integration/helpers";
import { slackMs } from "../../tests/helpers/time-slack";
import { createChatRouter } from "./chat";
import { createTopicsRouter } from "./topics";
import { createPermissionRouter } from "./permission";
import { cancelAsk } from "../lib/ask-user-bridge";
import { openSteerTarget, resetTurnSteer, type SteerTarget } from "../lib/turn-steer";
import { subagentResultCard } from "../services/subagent-wake";
import { decodeCol } from "../../shared/message-blob";
import { userRowMarks } from "../lib/user-row-marks";
import { registerProvider, removeProvider } from "../providers";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";

const TEST_DATA = testTmpDir("chat-unattended-ask-data");
beforeAll(() => setupTestDataDir(TEST_DATA));

// The abort route resolves the provider from the registry, not from the chat
// router's deps: an entry without a key is `connected: false`, so the route
// does not call a provider abort and the test stays on the route's behaviour.
registerProvider({ type: "openai", apiKey: "" } as never);
afterAll(() => { try { removeProvider("openai"); } catch { /* already gone */ } });

const ASK_TOOL = "mcp__topics__ask_user_question";
const QUESTION = "Which branch?";
const SCHEMA = { kind: "questions" as const, questions: [{ class: "decision" as const, question: QUESTION, header: "Branch", options: [{ label: "site" }, { label: "app" }] }] };

/**
 * What the provider's turn does: the nth run (a send or a re-adoption) follows
 * the nth script, every later one ends at once (`end`). `wait` opens the session
 * to steering and asks only when the test says so (`nextRoundAsks`), as a native
 * turn does at a later round.
 */
type Script = "ask-then-end" | "ask-then-hang" | "throw" | "wait" | "end";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ready: () => boolean, budgetMs = slackMs(5_000)): Promise<void> => {
  const deadline = Date.now() + budgetMs;
  while (!ready() && Date.now() < deadline) await sleep(20);
};

async function harness(sessionKey: string, script: Script | Script[]) {
  const scripts = Array.isArray(script) ? script : [script];
  const ctx: AppContext = await createTestAppContext();
  const sent: Array<{ type: string; [k: string]: unknown }> = [];
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = (m) => { sent.push(m as never); };
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void })
    .broadcastToTopicSubscribers = (_id, m) => { sent.push(m as never); };
  ctx.saveSingleTopic({
    id: sessionKey.slice("topic:".length), name: "wake", slug: "wake", parentId: null, links: [],
    sessionKey, color: "#5865f2", icon: "MessageSquare",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    archived: false, provider: "openai",
  } as Topic);

  const topicsRouter = createTopicsRouter(ctx, undefined, undefined, {
    // The relay posts the panel's answer to the chat route of this file, with its fake provider.
    answerRelayRoute: (...a: Parameters<typeof chatRouter>) => chatRouter(...a),
  } as never);
  const permissionRouter = createPermissionRouter(ctx, {});
  const post = (router: typeof topicsRouter, path: string, body: unknown) => {
    const url = new URL(`http://topics.test${path}`);
    return router(new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }), url, url.pathname, "POST") as Promise<Response>;
  };

  /** What the model's `ask_user_question` does end to end, as the provider sees it. */
  const legs: Array<Record<string, unknown>> = [];
  const askLikeAProvider = async (handler: StreamHandler, ending: boolean) => {
    const id = `toolu_ask_${legs.length}`;
    handler.onToolStart(id, ASK_TOOL, { questions: SCHEMA.questions } as never);
    handler.onToolExecStart?.(id);
    handler.onUserInputRequired?.(id, ASK_TOOL, SCHEMA);
    const leg = (await (await post(permissionRouter, `/api/sessions/${sessionKey}/ask-user`, {
      questions: [{ key: "branch", class: "decision", question: QUESTION, options: ["site", "app"] }],
      legMs: 200,
    })).json()) as Record<string, unknown>;
    legs.push(leg);
    if (!ending) return;
    handler.onToolResult(id, JSON.stringify(leg), leg.cancelled === true);
    handler.onDone({ content: [{ type: "text", text: `Asked, got ${JSON.stringify(leg)}` }] } as never);
  };

  let sends = 0;
  let runs = 0;
  let steerTarget: SteerTarget | null = null;
  const handlers: StreamHandler[] = [];
  const run = (handler: StreamHandler): Promise<{ runId: string }> => {
    const nth = runs++;
    const step = scripts[nth] ?? "end";
    handlers.push(handler);
    if (step === "end") { queueMicrotask(() => handler.onDone({ content: [{ type: "text", text: "ok" }] } as never)); return Promise.resolve({ runId: `run-${nth}` }); }
    if (step === "throw") return Promise.reject(new Error("provider exploded"));
    if (step === "wait") { steerTarget = openSteerTarget(sessionKey); return Promise.resolve({ runId: `run-${nth}` }); }
    void askLikeAProvider(handler, step === "ask-then-end");
    return Promise.resolve({ runId: `run-${nth}` });
  };
  const provider = {
    name: "fake-stream",
    capabilities: new Set(["streaming", "tool-phases"]),
    contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: () => {},
    unregisterStreamHandler: () => {},
    sendChat: (_sk: string, _message: string, handler: StreamHandler) => { sends++; return run(handler); },
    // A re-adoption after a restart (`mode: "reattach"`): the turn the provider kept alive goes on.
    reattach: (_sk: string, handler: StreamHandler) => run(handler).then((r) => r.runId),
    defaultModel: () => "fake-model",
    abort: async () => {},
    start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;

  const chatRouter = createChatRouter(ctx, {
    resolveProvider: () => provider,
    detectLocalhostAutoNav: () => {},
    bindTopicToProject: () => {},
    resolveProjectRef: () => null,
    getProjectIdForTopic: () => null,
    getWorkspaceProjects: () => [],
    autoBindProject: () => {},
    watchSessionForSubagents: () => {},
    updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(),
    WORKSPACE_DIR: testTmpDir("chat-unattended-ask-ws"),
  } as never);

  const chat = async (body: Record<string, unknown>): Promise<Response> => {
    const url = new URL("http://topics.test/api/chat");
    const resp = await chatRouter(chatRequest(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionKey, ...body }),
    }), url, "/api/chat", "POST");
    resp?.body?.cancel().catch(() => {});
    return resp as Response;
  };

  /** The exact body the sub-agent wake sends (`services/subagent-wake.ts`). */
  const wake = () => chat({
    messages: [{ role: "user", content: "The sub-agent finished." }],
    subagentResults: [subagentResultCard({ agentId: "a1", name: "scout", turn: 1, status: "completed", partial: false, text: "Two options, site or app." } as never)],
  });
  const person = () => chat({ messages: [{ role: "user", content: "Please decide" }] });
  /** Another agent writing to the chat (`send_chat_message`). */
  const agentMessage = () => chat({ fromAgent: true, messages: [{ role: "user", content: "ping from another agent" }] });
  const abort = () => post(topicsRouter, "/api/chat/abort", { sessionKey });
  const settled = () => until(() => !ctx.isStreaming(sessionKey));
  const panels = () => sent.filter((m) => m.type === "stream:tool_user_input_required");

  /** A person's message written while the turn runs, asking to join it (jarvis-channels' second message). */
  const personSteer = () => chat({ steer: true, messages: [{ role: "user", content: "Attilio here: ask me which branch" }] });
  const agentSteer = () => chat({ steer: true, fromAgent: true, messages: [{ role: "user", content: "another agent steering" }] });
  /** The running turn reaches its next round: it takes what was steered in, then asks. */
  const nextRoundAsks = async () => {
    steerTarget?.take();
    await askLikeAProvider(handlers[0]!, false);
  };
  /** The session is a board card's: a task names its topic. */
  const ownedByCard = (status = "in_progress") => {
    ctx.db.run("INSERT OR IGNORE INTO projects (id, name, path) VALUES ('p1', 'p', ?)", [testTmpDir("chat-unattended-ask-project")]);
    ctx.db.run(
    "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, assigned_topic_id) VALUES (?, 'p1', 'card', ?, ?, ?, ?)",
    [`task-${sessionKey}`, status, new Date().toISOString(), new Date().toISOString(), sessionKey.slice("topic:".length)],
    );
  };
  /** The running turn takes what was steered in, then is stopped: a restart cut it there. */
  const takeAndCut = async () => {
    steerTarget?.take();
    await until(() => !!steeredRow());
    steerTarget?.close();
    await abort();
    await settled();
  };
  const steeredRow = () => ctx.db.query(
    `SELECT id FROM messages WHERE session_key = ? AND role = 'user' AND blocks LIKE '%"kind":"steered"%'`,
  ).get(sessionKey) as { id: string } | null;
  /** The first user row of the chat: the wake's, in these tests. */
  const firstUserRow = () => ctx.db.query(
    "SELECT id FROM messages WHERE session_key = ? AND role = 'user' ORDER BY sort_order, rowid LIMIT 1",
  ).get(sessionKey) as { id: string };
  /** The re-adoption `reattachSurvivingChatTurns` sends after a restart: no message, no wake field. */
  const reattach = () => chat({ mode: "reattach", messages: [] });
  const finish = async () => {
    cancelAsk(sessionKey);
    steerTarget?.close();
    await abort();
    await settled();
  };

  const answerPanel = (toolCallId: string, answers: Record<string, string>) =>
    post(topicsRouter, "/api/chat/tool-response", { sessionKey, toolCallId, response: { kind: "questions", answers } });
  /** A window with this chat open (or closed again), as the socket set sees it. */
  const topicId = sessionKey.slice("topic:".length);
  const window = { readyState: 1, data: { openTopicIds: new Set([topicId]), focusedTopicId: null } } as never;
  const openWindow = () => { (ctx.wsClients as Set<unknown>).add(window); };
  const closeWindow = () => { (ctx.wsClients as Set<unknown>).delete(window); };

  return { ctx, sent, legs, answerPanel, openWindow, closeWindow, handlers, wake, person, chat, agentMessage, personSteer, agentSteer, nextRoundAsks, ownedByCard, takeAndCut, steeredRow, firstUserRow, reattach, abort, settled, finish, panels, sends: () => sends };
}

describe("a turn an automatic wake opened refuses to put a question on screen", () => {
  test("a woken turn asks: the leg is cancelled, no panel, the turn ends and the session is free", async () => {
    const sk = "topic:unattended-ask-ends";
    const h = await harness(sk, "ask-then-end");
    try {
      expect((await h.wake()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.sends()).toBe(1);
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(String(h.legs[0].reason)).toContain("nobody opened this turn");
      expect(h.panels()).toEqual([]);

      await h.settled();
      expect(h.ctx.isStreaming(sk)).toBeUndefined();
      expect((await h.agentMessage()).status).toBe(200);
      await h.settled();
    } finally {
      cancelAsk(sk);
    }
  });

  test("a woken turn that is aborted frees the session for the next agent message", async () => {
    const sk = "topic:unattended-ask-aborted";
    const h = await harness(sk, "ask-then-hang");
    try {
      expect((await h.wake()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      // The provider keeps the turn open after the refusal: only the abort ends it.
      expect(h.ctx.isStreaming(sk)).toBeDefined();
      expect((await h.agentMessage()).status).toBe(409);

      expect((await h.abort()).status).toBe(200);
      await h.settled();
      expect((await h.agentMessage()).status).toBe(200);
      await h.settled();
    } finally {
      cancelAsk(sk);
    }
  });

  test("a woken turn whose provider throws frees the session for the next agent message", async () => {
    const sk = "topic:unattended-ask-throws";
    const h = await harness(sk, "throw");
    try {
      expect((await h.wake()).status).toBe(200);
      await h.settled();
      expect(h.sends()).toBe(1);
      expect((await h.agentMessage()).status).toBe(200);
      await h.settled();
    } finally {
      cancelAsk(sk);
    }
  });

  test("control: a turn a person opened keeps its question pending, and an agent message gets 409", async () => {
    const sk = "topic:unattended-ask-person";
    const h = await harness(sk, "ask-then-hang");
    try {
      expect((await h.person()).status).toBe(200);
      await until(() => h.legs.length > 0);
      // The leg came back after its own 200 ms window with the question still waiting.
      expect(h.legs[0]).toMatchObject({ pending: true });
      expect(h.legs[0].cancelled).toBeUndefined();
      expect(h.panels().length).toBe(1);
      expect((await h.agentMessage()).status).toBe(409);
    } finally {
      cancelAsk(sk);
      await h.abort();
      await h.settled();
    }
  });

  test("a card's session is woken: its question stays pending, as on any card turn", async () => {
    const sk = "topic:unattended-ask-card";
    const h = await harness(sk, "ask-then-hang");
    try {
      h.ownedByCard();
      expect((await h.wake()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ pending: true });
      expect(h.legs[0].cancelled).toBeUndefined();
      expect(h.panels().length).toBe(1);
    } finally {
      await h.finish();
    }
  });

  test("a deferred wake resent with its fields and a resume count: still unattended", async () => {
    const sk = "topic:unattended-ask-deferred";
    const h = await harness(sk, "ask-then-end");
    try {
      // The body `process-exit-wake.ts` sends for a wake owed since an outage.
      expect((await h.chat({
        messages: [{ role: "user", content: "The command finished." }],
        processExit: { processId: "p1", exitCode: 0, label: "build" },
        ripresa: 1,
      })).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(h.panels()).toEqual([]);
      await h.settled();
    } finally {
      cancelAsk(sk);
    }
  });

  test("a boot resume of a woken turn keeps it unattended: read from the marks on its row", async () => {
    const sk = "topic:unattended-ask-boot";
    const h = await harness(sk, "ask-then-end");
    try {
      // The wake's row, as the route wrote it before the restart cut its turn.
      const row = h.ctx.appendLocalMessage(sk, "user", "The command finished.", undefined,
        userRowMarks({ processExit: { processId: "p1", exitCode: 0, label: "build" } }));
      // The body `ripresa-boot.ts` sends: only the words, the attempt and the row.
      expect((await h.chat({
        messages: [{ role: "user", content: "The command finished." }],
        ripresa: 1,
        resendOf: row.id,
      })).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(h.panels()).toEqual([]);
      await h.settled();
    } finally {
      cancelAsk(sk);
    }
  });

  test("a person's message steered into a woken turn puts its next question back on screen", async () => {
    resetTurnSteer();
    const sk = "topic:unattended-ask-steer";
    const h = await harness(sk, "wait");
    try {
      expect((await h.wake()).status).toBe(200);
      await until(() => h.handlers.length > 0);
      expect(h.ctx.isStreaming(sk)?.unattended).toBe(true);
      expect((await h.personSteer()).status).toBe(202);
      await h.nextRoundAsks();
      expect(h.legs[0]).toMatchObject({ pending: true });
      expect(h.panels().length).toBe(1);
    } finally {
      await h.finish();
    }
  });

  test("control: an agent's message steered into a woken turn leaves it unattended", async () => {
    resetTurnSteer();
    const sk = "topic:unattended-ask-agent-steer";
    const h = await harness(sk, "wait");
    try {
      expect((await h.wake()).status).toBe(200);
      await until(() => h.handlers.length > 0);
      expect((await h.agentSteer()).status).toBe(202);
      await h.nextRoundAsks();
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(h.panels()).toEqual([]);
    } finally {
      await h.finish();
    }
  });

  // A person's Retry of a wake's words resends the text alone: the copy is
  // drawn as the machine's, but a person opened its turn, live or re-adopted.
  test("a person's Retry of a wake, re-adopted after a restart: its question stays pending", async () => {
    const sk = "topic:unattended-ask-retry-reattach";
    const h = await harness(sk, ["end", "end", "ask-then-end"]);
    try {
      expect((await h.wake()).status).toBe(200);
      await h.settled();
      // ChatPane's Retry: the same words, no wake field.
      expect((await h.chat({ messages: [{ role: "user", content: "The sub-agent finished." }] })).status).toBe(200);
      await h.settled();
      expect((await h.reattach()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ pending: true });
      expect(h.panels().length).toBe(1);
    } finally {
      await h.finish();
    }
  });

  test("a boot resume of a wake a person steered into: its question stays pending", async () => {
    resetTurnSteer();
    const sk = "topic:unattended-ask-steer-boot";
    const h = await harness(sk, ["wait", "ask-then-end"]);
    try {
      expect((await h.wake()).status).toBe(200);
      await until(() => h.handlers.length > 0);
      expect((await h.personSteer()).status).toBe(202);
      await h.takeAndCut();
      // The boot resume names the wake's row: the last one that is not steered.
      expect((await h.chat({
        messages: [{ role: "user", content: "The sub-agent finished." }],
        ripresa: 1,
        resendOf: h.firstUserRow().id,
      })).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ pending: true });
      expect(h.panels().length).toBe(1);
    } finally {
      await h.finish();
    }
  });

  test("a wake an agent steered into, re-adopted after a restart: still unattended", async () => {
    resetTurnSteer();
    const sk = "topic:unattended-ask-agent-steer-reattach";
    const h = await harness(sk, ["wait", "ask-then-end"]);
    try {
      expect((await h.wake()).status).toBe(200);
      await until(() => h.handlers.length > 0);
      expect((await h.agentSteer()).status).toBe(202);
      await h.takeAndCut();
      expect((await h.reattach()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(h.panels()).toEqual([]);
    } finally {
      await h.finish();
    }
  });

  test("a card's session whose task is not running is woken: its question stays pending", async () => {
    const sk = "topic:unattended-ask-card-todo";
    const h = await harness(sk, "ask-then-hang");
    try {
      // Not in progress: the turn is no board turn, only the card's ownership keeps the panel.
      h.ownedByCard("todo");
      expect((await h.wake()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ pending: true });
      expect(h.panels().length).toBe(1);
    } finally {
      await h.finish();
    }
  });

  test("a woken turn re-adopted after a restart stays unattended: read from the wake's row", async () => {
    const sk = "topic:unattended-ask-reattach";
    const h = await harness(sk, ["end", "ask-then-end"]);
    try {
      expect((await h.wake()).status).toBe(200);
      await h.settled();
      expect((await h.reattach()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(h.panels()).toEqual([]);
    } finally {
      await h.finish();
    }
  });

  test("a wake resumed at boot, then re-adopted after a second restart: still unattended", async () => {
    const sk = "topic:unattended-ask-boot-then-reattach";
    const h = await harness(sk, "ask-then-end");
    try {
      const wakeRow = h.ctx.appendLocalMessage(sk, "user", "The command finished.", undefined,
        userRowMarks({ processExit: { processId: "p1", exitCode: 0, label: "build" } }));
      // The boot resume's copy: the same words, its mark without `wake`, chained to the wake's row.
      const copy = h.ctx.appendLocalMessage(sk, "user", "The command finished.", undefined,
        userRowMarks({ processExit: { processId: "p1", exitCode: 0, label: "build" } })?.map((b) => ({ ...b, wake: undefined })) as never);
      h.ctx.db.run(
        "INSERT INTO resend_counts (message_id, session_key, attempts, last_copy_id, updated_at) VALUES (?, ?, 1, ?, ?)",
        [wakeRow.id, sk, copy.id, new Date().toISOString()],
      );
      expect((await h.reattach()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(h.panels()).toEqual([]);
      await h.settled();
    } finally {
      cancelAsk(sk);
    }
  });

  test("a wake resumed at boot twice (two chains), then re-adopted: still unattended", async () => {
    const sk = "topic:unattended-ask-two-chains";
    const h = await harness(sk, "ask-then-end");
    try {
      const marks = () => userRowMarks({ processExit: { processId: "p1", exitCode: 0, label: "build" } });
      const bare = () => marks()?.map((b) => ({ ...b, wake: undefined })) as never;
      const wakeRow = h.ctx.appendLocalMessage(sk, "user", "The command finished.", undefined, marks());
      const copy = h.ctx.appendLocalMessage(sk, "user", "The command finished.", undefined, bare());
      // The copy answered, then was cut again: the boot opens a chain keyed by the copy itself.
      const copy2 = h.ctx.appendLocalMessage(sk, "user", "The command finished.", undefined, bare());
      const now = new Date().toISOString();
      h.ctx.db.run("INSERT INTO resend_counts (message_id, session_key, attempts, last_copy_id, updated_at) VALUES (?, ?, 1, ?, ?)", [wakeRow.id, sk, copy.id, now]);
      h.ctx.db.run("INSERT INTO resend_counts (message_id, session_key, attempts, last_copy_id, updated_at) VALUES (?, ?, 1, ?, ?)", [copy.id, sk, copy2.id, now]);
      expect((await h.reattach()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(h.panels()).toEqual([]);
      await h.settled();
    } finally {
      cancelAsk(sk);
    }
  });

  test("a boot resume reads the row it names, not the chat's last one", async () => {
    const sk = "topic:unattended-ask-resend-of";
    const h = await harness(sk, "ask-then-end");
    try {
      const row = h.ctx.appendLocalMessage(sk, "user", "The command finished.", undefined,
        userRowMarks({ processExit: { processId: "p1", exitCode: 0, label: "build" } }));
      // A later row with no mark: the chat's last user row is not the wake.
      h.ctx.appendLocalMessage(sk, "user", "Something else");
      expect((await h.chat({
        messages: [{ role: "user", content: "The command finished." }],
        ripresa: 1,
        resendOf: row.id,
      })).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(h.panels()).toEqual([]);
    } finally {
      await h.finish();
    }
  });

  test("a card lookup that throws costs nothing: the woken turn runs and keeps its question on screen", async () => {
    const sk = "topic:unattended-ask-card-lookup-throws";
    const h = await harness(sk, "ask-then-hang");
    try {
      // The board's table is gone: every lookup of a card on this session throws.
      h.ctx.db.run("ALTER TABLE tasks RENAME TO tasks_gone");
      expect((await h.wake()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ pending: true });
      expect(h.panels().length).toBe(1);
    } finally {
      await h.finish();
      h.ctx.db.run("ALTER TABLE tasks_gone RENAME TO tasks");
    }
  });
});

/** @covers SUBAGENT-35 */
describe("a woken turn keeps its panel when a window has the chat open", () => {
  test("window open: the panel stays, the turn ends, a person gets in, the click opens a new turn", async () => {
    resetTurnSteer();
    const sk = "topic:unattended-ask-watched";
    const h = await harness(sk, ["ask-then-end", "end", "end"]);
    try {
      h.openWindow();
      expect((await h.wake()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(h.panels().length).toBe(1);
      await h.settled();
      expect(h.ctx.isStreaming(sk)).toBeUndefined();

      const row = h.ctx.db.query("SELECT blocks FROM messages WHERE session_key = ? AND role = 'assistant' ORDER BY rowid DESC LIMIT 1").get(sk) as { blocks: Uint8Array | string };
      const blocks = String(decodeCol(row.blocks));
      expect(blocks).toContain('"status":"waiting_for_input"');
      expect(blocks).toContain('"askerGone":true');

      // Another message gets in at once: no turn holds the chat. (A person's own
      // message would end the panel as superseded, which is the existing rule.)
      expect((await h.agentMessage()).status).toBe(200);
      await h.settled();
      const before = h.sends();
      expect((await h.answerPanel("toolu_ask_0", { branch: "app" })).status).toBe(200);
      await until(() => h.sends() > before);
      expect(h.sends()).toBeGreaterThan(before);
      await h.settled();
    } finally {
      h.closeWindow();
      cancelAsk(sk);
    }
  });

  test("the window closes after the question: the chat is not held", async () => {
    resetTurnSteer();
    const sk = "topic:unattended-ask-window-closes";
    const h = await harness(sk, ["ask-then-end", "end"]);
    try {
      h.openWindow();
      expect((await h.wake()).status).toBe(200);
      await until(() => h.legs.length > 0);
      h.closeWindow();
      await h.settled();
      expect(h.ctx.isStreaming(sk)).toBeUndefined();
      expect((await h.agentMessage()).status).toBe(200);
      await h.settled();
    } finally {
      cancelAsk(sk);
    }
  });

  test("no window has the chat open: no panel, as before", async () => {
    const sk = "topic:unattended-ask-unwatched";
    const h = await harness(sk, "ask-then-end");
    try {
      expect((await h.wake()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.panels()).toEqual([]);
      await h.settled();
    } finally {
      cancelAsk(sk);
    }
  });
});
