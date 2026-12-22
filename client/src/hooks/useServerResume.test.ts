/**
 * Tests for `resumeStateAfter` - the rule that decides whether the chat is
 * being resumed BY THE SERVER right now.
 *
 * What it protects, in one line: while the boot resends the message on its
 * own, the composer must not keep offering Retry, because Retry resends the
 * same message and the chat already has a turn running.
 *
 * The "no" cases are the ones worth the file. A resume announced on the wrong
 * chat lights a banner under a composer nobody resumed; a resume that never
 * ends leaves that banner on top of a working answer forever.
 *
 * @covers CHAT-INT-02
 */
import { afterEach, describe, test, expect } from "bun:test";
import { createElement } from "react";
import { mount, type Harness } from "../test/reactHarness";
import { resumeStateAfter, useServerResume } from "./useServerResume";
import type { WSMessage } from "../types";

const KEY = "session-under-test";
const frame = (f: Record<string, unknown>) => f as unknown as WSMessage;

describe("resumeStateAfter", () => {
  test("a stream the server resumed turns it on", () => {
    expect(resumeStateAfter(false, frame({
      type: "stream:start", sessionKey: KEY, messageId: "m1", resumedBy: "server",
    }), KEY)).toBe(true);
  });

  test("an ordinary stream does not: a turn somebody asked for is not a resume", () => {
    expect(resumeStateAfter(false, frame({
      type: "stream:start", sessionKey: KEY, messageId: "m1",
    }), KEY)).toBe(false);
  });

  test("a new ordinary stream clears a resume left on", () => {
    expect(resumeStateAfter(true, frame({
      type: "stream:start", sessionKey: KEY, messageId: "m2",
    }), KEY)).toBe(false);
  });

  test("the first token closes it: the answer is now its own proof", () => {
    expect(resumeStateAfter(true, frame({
      type: "stream:content_chunk", sessionKey: KEY, content: "Il",
    }), KEY)).toBe(false);
    expect(resumeStateAfter(true, frame({
      type: "stream:thinking_chunk", sessionKey: KEY, content: "hm",
    }), KEY)).toBe(false);
  });

  test("the end closes it too, however it ended: a failed resume goes back to the banner", () => {
    expect(resumeStateAfter(true, frame({
      type: "stream:end", sessionKey: KEY, stopCause: "server-shutdown",
    }), KEY)).toBe(false);
    expect(resumeStateAfter(true, frame({ type: "stream:error", sessionKey: KEY }), KEY)).toBe(false);
  });

  test("another chat's frames say nothing about this one", () => {
    expect(resumeStateAfter(false, frame({
      type: "stream:start", sessionKey: "elsewhere", messageId: "m1", resumedBy: "server",
    }), KEY)).toBe(false);
    expect(resumeStateAfter(true, frame({
      type: "stream:end", sessionKey: "elsewhere",
    }), KEY)).toBe(true);
  });

  test("frames of another family leave the answer where it was", () => {
    expect(resumeStateAfter(true, frame({ type: "topic:updated", topicId: "t1" }), KEY)).toBe(true);
    expect(resumeStateAfter(false, frame({ type: "topic:updated", topicId: "t1" }), KEY)).toBe(false);
  });
});

/**
 * The hook on a live socket. Every composer subscribes to EVERY frame of the
 * window, and React 19 keeps an update whose updater returned `prev` in the
 * hook's queue, frame included, until that composer renders again: a pane in
 * the background held one per frame for hours (51,552 queued updates after 180
 * turns in the headless bench). A frame that changes nothing must not call the
 * setter at all.
 */
describe("useServerResume on the socket", () => {
  let harness: Harness | null = null;
  afterEach(() => { harness?.unmount(); harness = null; });

  function mountOn(sessionKey: string) {
    const handlers = new Set<(msg: WSMessage) => void>();
    const onMessage = (h: (msg: WSMessage) => void) => { handlers.add(h); return () => { handlers.delete(h); }; };
    // The pane is not keyed on the session: `show` swaps the topic in place.
    let current = sessionKey;
    const Probe = () => (useServerResume(current, onMessage) ? "resuming" : "idle");
    harness = mount(createElement(Probe));
    const h = harness;
    return {
      show: (key: string) => { current = key; h.rerender(); },
      send: (f: Record<string, unknown>) => { for (const fn of handlers) fn(frame(f)); },
      text: () => h.last().text,
      writes: () => h.stateWrites(),
    };
  }

  test("a stream of frames that change nothing never reaches React state", () => {
    const wire = mountOn(KEY);
    const before = wire.writes();
    for (let i = 0; i < 1000; i++) {
      wire.send({ type: "stream:thinking_chunk", sessionKey: "elsewhere", content: `t${i}` });
      wire.send({ type: "stream:content_chunk", sessionKey: KEY, content: `c${i}` });
      wire.send({ type: "task:usage-live", taskId: "x", liveTokens: i });
    }
    expect(wire.writes() - before).toBe(0);
    expect(wire.text()).toBe("idle");
  });

  test("a resume still lights and the first token still clears it, one write each", () => {
    const wire = mountOn(KEY);
    const before = wire.writes();
    wire.send({ type: "stream:start", sessionKey: KEY, messageId: "m1", resumedBy: "server" });
    expect(wire.text()).toBe("resuming");
    for (let i = 0; i < 50; i++) wire.send({ type: "stream:thinking_chunk", sessionKey: "elsewhere", content: "x" });
    expect(wire.text()).toBe("resuming");
    wire.send({ type: "stream:content_chunk", sessionKey: KEY, content: "Il" });
    expect(wire.text()).toBe("idle");
    expect(wire.writes() - before).toBe(2);
  });

  test("a resume left on a chat the pane swapped away from does not come back when it returns", () => {
    const wire = mountOn("A");
    wire.send({ type: "stream:start", sessionKey: "A", messageId: "m1", resumedBy: "server" });
    expect(wire.text()).toBe("resuming");
    wire.show("B");
    expect(wire.text()).toBe("idle");
    wire.send({ type: "stream:thinking_chunk", sessionKey: "B", content: "x" });
    // A ends while the pane listens for B: B's handler ignores it.
    wire.send({ type: "stream:end", sessionKey: "A" });
    wire.show("A");
    expect(wire.text()).toBe("idle");
  });
});
