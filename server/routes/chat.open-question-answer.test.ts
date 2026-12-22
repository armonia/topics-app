/**
 * THE ANSWER TO AN OPEN QUESTION CLOSES IT WHEN IT IS STORED.
 *
 * The client used to close the question with a second request after the send.
 * A turn that stayed open for 14 hours across a restart, then a reload, and
 * that request never left: the answer was in the chat, the question still
 * pinned, and the person answered twice. Real route, real database, and a
 * provider whose turn never ends.
 * @covers OPENQ-09
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { openQuestionAnswerLead } from "../../shared/open-questions";
import { askOpenQuestion, listOpenQuestions } from "../services/open-questions";
import type { AIProvider } from "../providers/types";
import type { AppContext, Topic } from "../types";
import { createChatRouter } from "./chat";
import { createGoalsRouter } from "./goals";
import { openSteerTarget } from "../lib/turn-steer";
import type { StreamHandler } from "../providers/types";

const ROOT = testTmpDir("chat-openq");
let ctx: AppContext;
let chat: ReturnType<typeof createChatRouter>;
const frames: Array<Record<string, unknown>> = [];
/** What reached the agent, and the handler that lets a test end its turn. */
const sent: string[] = [];
const handlers = new Map<string, StreamHandler>();

beforeAll(async () => {
  setupTestDataDir(`${ROOT}/data`);
  ctx = await createTestAppContext();
  ctx.wsClients.add({ readyState: 1, data: { id: "w", remote: false }, send: (p: string) => { frames.push(JSON.parse(p)); return 0; } } as never);
  const provider = {
    name: "topics",
    capabilities: new Set(["streaming"]),
    contextStrategy: "history-aware",
    connected: true,
    registerStreamHandler: (sessionKey: string, _runId: string | undefined, h: StreamHandler) => { handlers.set(sessionKey, h); },
    unregisterStreamHandler: () => {},
    // What the route hands over, whole: the answer must be in it.
    sendChat: (...args: unknown[]) => { sent.push(JSON.stringify(args)); return new Promise<{ runId?: string }>(() => {}); },
    defaultModel: () => "fake-model",
    abort: async () => {}, start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;
  chat = createChatRouter(ctx, {
    resolveProvider: () => provider,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null,
    getProjectIdForTopic: () => null, getWorkspaceProjects: () => [], autoBindProject: () => {},
    watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: `${ROOT}/ws`,
  } as never);
}, 30_000);
beforeEach(() => { frames.length = 0; });
afterAll(() => { cleanupTestDataDir(ROOT); });

function topic(name: string): { id: string; sessionKey: string } {
  const now = new Date().toISOString();
  const t = { id: `t-${name}`, sessionKey: `topic:${name}` };
  ctx.saveSingleTopic({
    ...t, name, slug: name, parentId: null, links: [], color: "#5865f2", icon: "MessageSquare",
    createdAt: now, updatedAt: now, archived: false, provider: "topics",
  } as Topic);
  return t;
}

const stored = (sessionKey: string, content: string) =>
  ctx.db.prepare("SELECT 1 FROM messages WHERE session_key = ? AND content = ?").all(sessionKey, content).length;

async function post(sessionKey: string, content: string, extra: Record<string, unknown> = {}): Promise<number> {
  const url = new URL("http://topics.test/api/chat");
  const req = new Request(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }], ...extra }),
  });
  const resp = (await chat(req, url, url.pathname, "POST"))!;
  if (resp.status === 200) resp.body?.cancel().catch(() => {});
  return resp.status;
}

const openIds = (topicId: string) => listOpenQuestions(ctx.db, topicId).map((q) => q.id);

describe("the message that answers an open question closes it", () => {
  test("closed and announced while the turn it started is still running", async () => {
    const t = topic("openq-one");
    const q = askOpenQuestion(ctx.db, { topicId: t.id, question: "What on the 29th?", options: [] });
    const other = askOpenQuestion(ctx.db, { topicId: t.id, question: "Which room?", options: [] });

    expect(await post(t.sessionKey, `${openQuestionAnswerLead(q)} let me see the programme`)).toBe(200);

    expect(openIds(t.id)).toEqual([other.id]);
    const announced = frames.filter((f) => f.type === "open-questions:updated");
    expect(announced).toHaveLength(1);
    expect(announced[0]).toMatchObject({ topicId: t.id, questions: [{ id: other.id }] });
  });

  test("answers merged with other queued messages in one send all close", async () => {
    const t = topic("openq-merged");
    const a = askOpenQuestion(ctx.db, { topicId: t.id, question: "A?", options: [] });
    const b = askOpenQuestion(ctx.db, { topicId: t.id, question: "B?", options: [] });
    expect(await post(t.sessionKey, `a note\n\n${openQuestionAnswerLead(a)} yes\n\n${openQuestionAnswerLead(b)} no`)).toBe(200);
    expect(openIds(t.id)).toEqual([]);
  });

  test("a refused message and an ordinary one leave the question open", async () => {
    const t = topic("openq-refused");
    const q = askOpenQuestion(ctx.db, { topicId: t.id, question: "Ship it?", options: [] });
    expect(await post(t.sessionKey, "Ship it? I will think about it")).toBe(200);
    expect(openIds(t.id)).toEqual([q.id]);
    // The turn above never ends: the answer is refused before its row exists.
    expect(await post(t.sessionKey, `${openQuestionAnswerLead(q)} yes`)).toBe(409);
    expect(openIds(t.id)).toEqual([q.id]);
  });

  test("answered while the agent works: open until the message is stored, then it reaches the agent", async () => {
    const t = topic("openq-busy");
    const q = askOpenQuestion(ctx.db, { topicId: t.id, question: "Update the channels too?", options: [] });
    const answer = `${openQuestionAnswerLead(q)} yes, update them`;
    expect(await post(t.sessionKey, "a long job")).toBe(200);

    // The window's send is refused and waits in its queue: nothing on the server may close the question.
    expect(await post(t.sessionKey, answer)).toBe(409);
    const goals = createGoalsRouter(ctx);
    const url = new URL(`http://topics.test/api/topics/${t.id}/open-questions/${q.id}/answer`);
    await goals(new Request(url, { method: "POST" }), url, url.pathname, "POST");
    expect(stored(t.sessionKey, answer)).toBe(0);
    expect(openIds(t.id)).toEqual([q.id]);

    // The turn ends and the queued message leaves.
    handlers.get(t.sessionKey)!.onDone({ result: "Done.", turnEnd: { end: "end_turn" } });
    let status = 409;
    for (let i = 0; i < 100 && status === 409; i++) {
      await Bun.sleep(20);
      status = await post(t.sessionKey, answer);
    }
    expect(status).toBe(200);
    for (let i = 0; i < 100 && !sent.some((s) => s.includes("yes, update them")); i++) await Bun.sleep(20);
    expect(sent.some((s) => s.includes("yes, update them"))).toBe(true);
    expect(stored(t.sessionKey, answer)).toBe(1);
    expect(openIds(t.id)).toEqual([]);
  });

  test("answered as a steer the turn takes: closed only when the turn has read it", async () => {
    const t = topic("openq-steer-taken");
    const q = askOpenQuestion(ctx.db, { topicId: t.id, question: "Which port?", options: [] });
    const answer = `${openQuestionAnswerLead(q)} 2222`;
    expect(await post(t.sessionKey, "a long job")).toBe(200);
    const target = openSteerTarget(t.sessionKey);

    expect(await post(t.sessionKey, answer, { steer: true })).toBe(202);
    expect(openIds(t.id)).toEqual([q.id]);

    expect(target.take()).toEqual([answer]);
    expect(stored(t.sessionKey, answer)).toBe(1);
    expect(openIds(t.id)).toEqual([]);
    target.close();
    handlers.get(t.sessionKey)!.onDone({ result: "Done.", turnEnd: { end: "end_turn" } });
  });

  test("answered as a steer the turn never takes: open until it goes as a turn of its own", async () => {
    const t = topic("openq-steer-returned");
    const q = askOpenQuestion(ctx.db, { topicId: t.id, question: "Tell the client?", options: [] });
    const answer = `${openQuestionAnswerLead(q)} tell them tonight`;
    expect(await post(t.sessionKey, "a long job")).toBe(200);
    const target = openSteerTarget(t.sessionKey);
    expect(await post(t.sessionKey, answer, { steer: true })).toBe(202);

    target.close();
    expect(stored(t.sessionKey, answer)).toBe(0);
    expect(openIds(t.id)).toEqual([q.id]);

    handlers.get(t.sessionKey)!.onDone({ result: "Done.", turnEnd: { end: "end_turn" } });
    const reached = () => sent.some((s) => s.includes("tell them tonight"));
    // The route retries on its own timer as well as on the turn end: wait on the fact.
    for (let i = 0; i < 400 && !reached(); i++) await Bun.sleep(25);
    expect(reached()).toBe(true);
    expect(stored(t.sessionKey, answer)).toBe(1);
    expect(openIds(t.id)).toEqual([]);
  }, 20_000);

  test("the same words in another chat close nothing there", async () => {
    const t = topic("openq-here");
    const elsewhere = topic("openq-elsewhere");
    const q = askOpenQuestion(ctx.db, { topicId: t.id, question: "Here?", options: [] });
    expect(await post(elsewhere.sessionKey, `${openQuestionAnswerLead(q)} yes`)).toBe(200);
    expect(openIds(t.id)).toEqual([q.id]);
  });
});
