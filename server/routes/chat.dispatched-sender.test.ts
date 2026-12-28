/**
 * A DISPATCHED TURN IS A PERSON'S ONLY WHEN THE CHANNEL SAYS SO (`sender.kind`).
 *
 * `fromAgent` on POST /api/chat marks a message sent by an agent (send_chat_message,
 * new_topic). The route must not treat it as typed by a person: that would settle
 * the answers the relay still owes to the model, and clear goal check-ins. The
 * observable is the answer relay: a person's turn takes what is owed, an agent's
 * does not. Drives the real route with a spy relay. @covers SUBAGENT-19
 * @covers CHAT-COMPACT-08
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";
import { nativePersonRows } from "../providers/native/history-source";
import { personWordsOfThread } from "../providers/native/compaction-user-words";

const ROOT = testTmpDir("chat-dispatched-sender");
const PROJECT = join(ROOT, "project");

let takeOwedCalls = 0;
let ctx: AppContext;
let chat: ReturnType<typeof createChatRouter>;

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  mkdirSync(PROJECT, { recursive: true });
  ctx = await createTestAppContext();
  const provider = {
    name: "native", capabilities: new Set(["streaming"]), contextStrategy: "inline-system",
    get connected() { return true; },
    registerStreamHandler: () => {}, unregisterStreamHandler: () => {},
    sendChat: async (_sk: string, _message: string, handler: StreamHandler) => {
      queueMicrotask(() => handler.onDone({ result: "ok", turnEnd: { end: "end_turn" } } as never));
      return { runId: "run" };
    },
    defaultModel: () => "claude-opus-5", abort: async () => {}, start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;
  const answerRelay = {
    claim: () => null,
    takeOwed: () => { takeOwedCalls++; return null; },
    heard: () => {},
    notCarried: () => {},
  };
  chat = createChatRouter(ctx, {
    resolveProvider: () => provider, resolveProviderByName: () => provider,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null,
    getProjectIdForTopic: () => null, getWorkspaceProjects: () => [], autoBindProject: () => {},
    watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: join(ROOT, "ws"), answerRelay,
  } as never);
});
afterAll(() => cleanupTestDataDir(ROOT));

function topic(tid: string): string {
  const now = new Date().toISOString();
  ctx.saveSingleTopic({
    id: tid, name: tid, slug: tid, parentId: null, links: [], sessionKey: `topic:${tid}`, color: "", icon: "chat",
    createdAt: now, updatedAt: now, archived: false, provider: "native", projectPath: PROJECT,
  } as Topic);
  return `topic:${tid}`;
}

/** One turn through the real route, read to its end; returns how often the relay was asked for owed answers. */
async function takeOwedCallsFor(sessionKey: string, extra: Record<string, unknown>): Promise<number> {
  const before = takeOwedCalls;
  const url = new URL("http://topics.test/api/chat");
  const body = JSON.stringify({ sessionKey, messages: [{ role: "user", content: "hello" }], ...extra });
  const resp = (await chat(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body }), url, url.pathname, "POST"))!;
  expect(resp.status).toBe(200);
  const reader = resp.body!.getReader();
  while (!(await reader.read()).done) { /* the turn's frames */ }
  return takeOwedCalls - before;
}

// The exact body shape of services/channels `chat_body`: `dispatched: true` always, `sender` only for a person.
const person = { channel: "whatsapp", id: "39@s.whatsapp.net", name: "Chiara", owner: false, kind: "person" };
const channelBody = { dispatched: true, clientMessageId: "k" };

describe("dispatched turns from the channels service", () => {
  test("a person's dispatched turn takes the answers the relay owes", async () => {
    expect(await takeOwedCallsFor(topic("d-person"), { ...channelBody, sender: person })).toBe(1);
  });

  test("a cron dispatch (no sender) does not", async () => {
    expect(await takeOwedCallsFor(topic("d-cron"), channelBody)).toBe(0);
  });

  test("after a cut the person's channel message counts as theirs, a cron's does not", async () => {
    const written = async (key: string, extra: Record<string, unknown>) => {
      await takeOwedCallsFor(key, extra);
      return personWordsOfThread(nativePersonRows(ctx, key)).map((w) => w.text);
    };
    expect(await written(topic("w-person"), { dispatched: true, sender: person })).toEqual(["hello"]);
    expect(await written(topic("w-owner"), { dispatched: true, sender: { ...person, owner: true } })).toEqual(["hello"]);
    expect(await written(topic("w-cron"), { dispatched: true })).toEqual([]);
  });

  test("a sender without kind stays a machine turn", async () => {
    const { kind: _kind, ...legacy } = person;
    expect(await takeOwedCallsFor(topic("d-legacy"), { ...channelBody, sender: legacy })).toBe(0);
  });
});
