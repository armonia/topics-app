/**
 * «Empty» is one definition for both kinds of new chat: the standalone draft
 * and a project's new chat. Touching it (a click, a key) never makes it yours;
 * only text or an attachment does.
 *
 * @covers LAYOUT-02
 * @covers CHAT-NEWEMPTY-01
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  findEmptyDraftPane, forgetDraft, forgetProjectNewChat, isDraftDisposable, isProjectNewChatEmpty,
  projectNewChatIds, registerProjectNewChat, setDraftDirty,
} from "./draftPane";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  for (const id of projectNewChatIds()) forgetProjectNewChat(id);
  forgetDraft("draft:a");
});

describe("standalone draft", () => {
  test("an empty draft is disposable however much it was touched", () => {
    setDraftDirty("draft:a", false);
    expect(isDraftDisposable("draft:a")).toBe(true);
    expect(findEmptyDraftPane(["chat-1", "draft:a"])).toBe("draft:a");
  });

  test("a draft with text or an attachment is not disposable", () => {
    setDraftDirty("draft:a", true);
    expect(isDraftDisposable("draft:a")).toBe(false);
    expect(findEmptyDraftPane(["draft:a"])).toBeNull();
  });

  test("a real chat is never disposable", () => {
    expect(isDraftDisposable("topic-1")).toBe(false);
  });
});

describe("project new chat", () => {
  test("registered and blank is empty; text makes it not empty; the first message forgets it", () => {
    registerProjectNewChat("t1", "/p");
    expect(isProjectNewChatEmpty("t1")).toBe(true);
    setDraftDirty("t1", true);
    expect(isProjectNewChatEmpty("t1")).toBe(false);
    setDraftDirty("t1", false);
    expect(isProjectNewChatEmpty("t1")).toBe(true);
    forgetProjectNewChat("t1");
    expect(isProjectNewChatEmpty("t1")).toBe(false);
    expect(projectNewChatIds()).toEqual([]);
  });

  test("a topic that was never registered is not a new chat", () => {
    expect(isProjectNewChatEmpty("t-unknown")).toBe(false);
  });
});
