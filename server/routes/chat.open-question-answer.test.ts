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

const ROOT = testTmpDir("chat-openq");
let ctx: AppContext;
let chat: ReturnType<typeof createChatRouter>;
const frames: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  setupTestDataDir(`${ROOT}/data`);
  ctx = await createTestAppContext();
  ctx.wsClients.add({ readyState: 1, data: { id: "w", remote: false }, send: (p: string) => { frames.push(JSON.parse(p)); return 0; } } as never);
  const provider = {
    name: "topics",
    capabilities: new Set(["streaming"]),
    contextStrategy: "history-aware",
    connected: true,
    registerStreamHandler: () => {}, unregisterStreamHandler: () => {},
    sendChat: () => new Promise<{ runId?: string }>(() => {}),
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

async function post(sessionKey: string, content: string): Promise<number> {
  const url = new URL("http://topics.test/api/chat");
  const req = new Request(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }] }),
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

  test("the same words in another chat close nothing there", async () => {
    const t = topic("openq-here");
    const elsewhere = topic("openq-elsewhere");
    const q = askOpenQuestion(ctx.db, { topicId: t.id, question: "Here?", options: [] });
    expect(await post(elsewhere.sessionKey, `${openQuestionAnswerLead(q)} yes`)).toBe(200);
    expect(openIds(t.id)).toEqual([q.id]);
  });
});
