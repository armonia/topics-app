/**
 * One detached login window per topic, and back to the main window when the
 * wait ends (card 92de2897: 7 windows nobody asked for, in 3 calls).
 *
 * Run with: `bun test tests/unit/login-detached-window.test.ts`
 *
 * @covers BROWSER-LOGIN-01
 */
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { configureAttentionStore } from "../../server/attention/store";
import type { OutboundMessage } from "../../shared/ws-outbound";
import {
  announceLoginDone,
  announceLoginRequest,
  DETACHED_LOGIN_TTL_MS,
  resetDetachedLogins,
} from "../../server/routes/browser-login-request";
import { handleLoginDone, handleLoginRequest } from "../../client/src/lib/loginRequestCore";

type Frame = Record<string, unknown> & { type: string };

/**
 * The real fan-out: every frame the server broadcasts reaches every open
 * window, and each one runs the same client handlers it runs in the app.
 * `windows` counts the OS windows on screen; a pop-out adds one, a released
 * topic in a window that held nothing else closes it.
 */
function desktop(openWindows: Array<{ label: string; main: boolean; topics: string[] }>) {
  const windows = openWindows.map((w) => ({ ...w, topics: [...w.topics] }));
  const popOuts: string[] = [];
  const reattached: string[] = [];
  const pending: Promise<unknown>[] = [];
  const shownInMain = (topicId: string) => windows.some((w) => w.main && w.topics.includes(topicId));
  const deliver = (frame: Frame) => {
    for (const win of [...windows]) {
      if (frame.type === "browser:login-request") {
        pending.push(handleLoginRequest(frame as never, {
          focusTab: () => {},
          raiseWindow: () => {},
          shownInMain,
          isMain: () => win.main,
          popOut: async (topicId) => {
            popOuts.push(`${win.label}->${topicId}`);
            windows.push({ label: `detached-${popOuts.length}`, main: false, topics: [topicId] });
            return true;
          },
        }));
      }
      if (frame.type === "browser:login-done" && !win.main) {
        pending.push(handleLoginDone(frame as never, {
          holdsTopic: (topicId) => win.topics.includes(topicId),
          reattach: async (topicId) => {
            reattached.push(`${win.label}->${topicId}`);
            windows.find((w) => w.main)!.topics.push(topicId);
            return true;
          },
          release: (topicId) => {
            win.topics = win.topics.filter((id) => id !== topicId);
            if (win.topics.length === 0) windows.splice(windows.indexOf(win), 1);
          },
        }));
      }
    }
  };
  return {
    windows,
    popOuts,
    reattached,
    deps: (now = () => Date.now()) => ({
      broadcastToAll: (m: OutboundMessage) => deliver(m as unknown as Frame),
      getTopicBySessionKey: (key: string) => (key === "sess-jarvis" ? { id: "jarvis" } : null),
      now,
    }),
    settle: async () => { while (pending.length) await pending.shift(); },
  };
}

beforeEach(() => {
  resetDetachedLogins();
  configureAttentionStore({ recordRow: () => null }, { fresh: true });
});
afterEach(() => {
  resetDetachedLogins();
  configureAttentionStore({}, { fresh: true });
});

describe("a detached login opens ONE window (a)", () => {
  it("with 2 windows open, a detached login-request opens a single new window", async () => {
    const d = desktop([
      { label: "main", main: true, topics: ["other"] },
      { label: "group-1", main: false, topics: ["other-2"] },
    ]);
    announceLoginRequest(d.deps(), { contextId: "login-1", url: "https://x.test/login", detached: true, sessionKey: "sess-jarvis" });
    await d.settle();
    expect(d.popOuts).toEqual(["main->jarvis"]);
    expect(d.windows.length).toBe(3);
  });

  it("a second request for the same topic does not open another window", async () => {
    const d = desktop([
      { label: "main", main: true, topics: ["other"] },
      { label: "group-1", main: false, topics: ["other-2"] },
    ]);
    const frames: Frame[] = [];
    const deps = d.deps();
    const spy = { ...deps, broadcastToAll: (m: OutboundMessage) => { frames.push(m as unknown as Frame); deps.broadcastToAll(m); } };
    announceLoginRequest(spy, { contextId: "login-1", url: "https://x.test/login", detached: true, sessionKey: "sess-jarvis" });
    await d.settle();
    // The agent calls again (same or a new login tab): the window already open is raised.
    announceLoginRequest(spy, { contextId: "login-1", url: "https://x.test/login", detached: true, sessionKey: "sess-jarvis" });
    announceLoginRequest(spy, { contextId: "login-2", url: "https://x.test/login", detached: true, sessionKey: "sess-jarvis" });
    await d.settle();
    expect(d.popOuts).toEqual(["main->jarvis"]);
    expect(d.windows.length).toBe(3);
    expect(frames.map((f) => f.detached)).toEqual([true, false, false]);
  });

  it("another topic still gets its own detached window", () => {
    const frames: Frame[] = [];
    const deps = { broadcastToAll: (m: OutboundMessage) => frames.push(m as unknown as Frame), getTopicBySessionKey: () => null };
    announceLoginRequest(deps, { contextId: "a", url: "u", detached: true, topicId: "t1" });
    announceLoginRequest(deps, { contextId: "b", url: "u", detached: true, topicId: "t2" });
    expect(frames.map((f) => f.detached)).toEqual([true, true]);
  });
});

describe("the detached window goes back to main (b)", () => {
  for (const reason of ["logged_in", "timeout"] as const) {
    it(`reattaches on login-done (${reason})`, async () => {
      const d = desktop([
        { label: "main", main: true, topics: ["other"] },
        { label: "group-1", main: false, topics: ["other-2"] },
      ]);
      announceLoginRequest(d.deps(), { contextId: "login-1", url: "https://x.test/login", detached: true, sessionKey: "sess-jarvis" });
      await d.settle();
      expect(d.windows.length).toBe(3);

      expect(announceLoginDone(d.deps(), { contextId: "login-1", reason, sessionKey: "sess-jarvis" })).toBe(true);
      await d.settle();
      expect(d.reattached).toEqual(["detached-1->jarvis"]);
      expect(d.windows.map((w) => w.label)).toEqual(["main", "group-1"]);
      expect(d.windows[0]!.topics).toContain("jarvis");

      // Released: the topic's next detached login opens a window again.
      announceLoginRequest(d.deps(), { contextId: "login-3", url: "https://x.test/login", detached: true, topicId: "fresh" });
      await d.settle();
      expect(d.popOuts.length).toBe(2);
    });
  }

  it("reattaches when the wait ends on the login tab of a repeated request", async () => {
    const d = desktop([
      { label: "main", main: true, topics: ["other"] },
      { label: "group-1", main: false, topics: ["other-2"] },
    ]);
    announceLoginRequest(d.deps(), { contextId: "login-1", url: "https://x.test/login", detached: true, sessionKey: "sess-jarvis" });
    await d.settle();
    // The agent starts over with a new login tab: no new window, and its wait still counts.
    announceLoginRequest(d.deps(), { contextId: "login-2", url: "https://x.test/login", detached: true, sessionKey: "sess-jarvis" });
    await d.settle();
    expect(d.windows.length).toBe(3);
    expect(announceLoginDone(d.deps(), { contextId: "login-2", reason: "timeout", sessionKey: "sess-jarvis" })).toBe(true);
    await d.settle();
    expect(d.reattached).toEqual(["detached-1->jarvis"]);
    expect(d.windows.map((w) => w.label)).toEqual(["main", "group-1"]);
  });

  it("a login that never detached, or another tab of the topic, announces nothing", () => {
    const broadcastToAll = mock(() => {});
    const deps = { broadcastToAll, getTopicBySessionKey: () => null };
    announceLoginRequest(deps, { contextId: "a", url: "u", detached: false, topicId: "t1" });
    broadcastToAll.mockClear();
    expect(announceLoginDone(deps, { contextId: "a", reason: "logged_in", topicId: "t1" })).toBe(false);
    announceLoginRequest(deps, { contextId: "b", url: "u", detached: true, topicId: "t1" });
    broadcastToAll.mockClear();
    expect(announceLoginDone(deps, { contextId: "other", reason: "logged_in", topicId: "t1" })).toBe(false);
    expect(broadcastToAll).not.toHaveBeenCalled();
  });

  it("a stale detached login (agent died mid-wait) stops blocking after the TTL", () => {
    let now = 1_000;
    const frames: Frame[] = [];
    const deps = { broadcastToAll: (m: OutboundMessage) => frames.push(m as unknown as Frame), getTopicBySessionKey: () => null, now: () => now };
    announceLoginRequest(deps, { contextId: "a", url: "u", detached: true, topicId: "t1" });
    now += DETACHED_LOGIN_TTL_MS + 1;
    announceLoginRequest(deps, { contextId: "b", url: "u", detached: true, topicId: "t1" });
    expect(frames.map((f) => f.detached)).toEqual([true, true]);
  });
});
