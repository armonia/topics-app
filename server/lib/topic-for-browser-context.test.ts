/** @covers BROWSER-CHAT-01 */
import { describe, expect, test } from "bun:test";
import type { Topic } from "../types";
import { resolveTopicForBrowserContext } from "./topic-for-browser-context";

const topic = (id: string, over: Partial<Topic> = {}) => ({ id, sessionKey: `topic:${id.slice(0, 8)}`, ...over }) as Topic;

function lookup(topics: Topic[]) {
  let scans = 0;
  return {
    get scans() { return scans; },
    getTopicById: (id: string) => topics.find(t => t.id === id) ?? null,
    getTopicBySessionKey: (key: string) => topics.find(t => t.sessionKey === key) ?? null,
    loadTopics: () => { scans++; return { topics: Object.fromEntries(topics.map(t => [t.id, t])) }; },
  };
}

describe("resolveTopicForBrowserContext", () => {
  const chat = topic("aaaaaaaa-1111-2222-3333-444444444444");

  test("a chat pane (full topic id) resolves without scanning the table", () => {
    const l = lookup([chat]);
    expect(resolveTopicForBrowserContext(chat.id, l)).toBe(chat);
    expect(l.scans).toBe(0);
  });

  test("the 8-char prefix resolves through the session key, without scanning", () => {
    const l = lookup([chat]);
    expect(resolveTopicForBrowserContext("aaaaaaaa", l)).toBe(chat);
    expect(l.scans).toBe(0);
  });

  test("a contextId saved in browserState still resolves, through the scan", () => {
    const saved = topic("bbbbbbbb-1111-2222-3333-444444444444", { browserState: { contextId: "ctx-x" } as Topic["browserState"] });
    const l = lookup([chat, saved]);
    expect(resolveTopicForBrowserContext("ctx-x", l)).toBe(saved);
    expect(resolveTopicForBrowserContext("term-unknown", l)).toBeNull();
  });
});
