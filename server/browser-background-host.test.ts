/** @covers NATDEL-06 */
import { describe, expect, test } from "bun:test";
import {
  createBackgroundPages, createBackgroundShellLink, keepsExecutor, type BackgroundOrder, type ExecutorSeat,
} from "./browser-background-host";
import { createNativeDelegateRegistry, handleNativeDelegationFrame } from "./browser-native-delegate";
import { hasAttachedPane } from "./browser-viewer-count";

const CTX = "task-1234abcd-a9999";
const OTHER = "task-5678abcd-a9999";

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CHAT = "chat-1";

function setup(opts: { connected?: boolean; mute?: string[]; background?: boolean; restMaxMs?: number; working?: () => boolean; viewed?: boolean } = {}) {
  const registry = createNativeDelegateRegistry();
  const sent: BackgroundOrder[] = [];
  let clock = 0;
  let closed = () => {};
  const pages = createBackgroundPages({
    registry,
    link: {
      connected: () => opts.connected !== false,
      send(order) {
        sent.push(order);
        if (order.op === "host" && !opts.mute?.includes(order.contextId)) registry.register(order.contextId, () => {}, "host");
        return true;
      },
      onClosed: (listener) => { closed = listener; },
    },
    isBackground: () => opts.background !== false,
    urlFor: () => "https://example.com/",
    agentOf: (contextId) => ({ topicId: `topic-${contextId}`, sessionKey: `session-${contextId}` }),
    chatOf: (contextId) => (contextId === CHAT ? { windowTopicId: "parent-chat", sessionKey: `session-${contextId}` } : null),
    hasPane: () => !!opts.viewed,
    isWorking: () => opts.working?.() ?? false,
    restMaxMs: opts.restMaxMs,
    waitMs: 30,
    pollMs: 1,
    now: () => (clock += 5),
  });
  return { registry, sent, pages, ops: () => sent.map((o) => `${o.op} ${o.contextId}`), loseLink: () => closed() };
}

describe("background native pane for a card tab", () => {
  test("asks the desktop app and returns once the context has an executor", async () => {
    const { registry, sent, pages } = setup();
    await Promise.all([pages.ensure(CTX), pages.ensure(CTX)]);
    expect(sent).toEqual([{ op: "host", contextId: CTX, url: "https://example.com/", agentTopicId: `topic-${CTX}` }]);
    expect(registry.isDelegated(CTX)).toBe(true);
  });

  test("asks nothing without a desktop app, or for a context that is no chat's and no card's", async () => {
    const none = setup({ connected: false });
    expect(none.pages.ensure(CTX)).toBeNull();
    expect(none.pages.ensure(CHAT)).toBeNull();
    const other = setup();
    expect(other.pages.ensure("term-1")).toBeNull();
    expect([...none.sent, ...other.sent]).toEqual([]);
  });

  test("a chat's page is asked for with the chat whose window takes it", async () => {
    const { registry, sent, pages, ops } = setup();
    await pages.ensure(CHAT);
    expect(sent).toEqual([{ op: "host", contextId: CHAT, url: "https://example.com/", chatTopicId: "parent-chat" }]);
    expect(registry.isDelegated(CHAT)).toBe(true);
    pages.restSession(`session-${CHAT}`);
    expect(ops().slice(1)).toEqual([`rest ${CHAT}`]);
    pages.release(CHAT);
  });

  test("a chat page somebody already has a pane on is not asked for", () => {
    const { pages, sent } = setup({ viewed: true });
    expect(pages.ensure(CHAT)).toBeNull();
    expect(sent).toEqual([]);
  });

  for (const [kind, contextId] of [["chat", CHAT], ["card tab", CTX]] as const) {
    test(`a real pane of a ${kind} is not a screen in sight: the app stays awake until the turn ends`, async () => {
      const { pages, sent, ops } = setup({ background: false, working: () => true });
      await pages.ensure(contextId);
      expect(ops()).toEqual([`host ${contextId}`, `hold ${contextId}`]);
      // The app lets its hold go when a pane takes a background page: said again.
      expect(pages.ensure(contextId)).toBeNull();
      expect(ops().slice(2)).toEqual([`hold ${contextId}`]);
      pages.restSession(`session-${contextId}`);
      // The hold ends, the page the app may still keep does not.
      expect(sent.slice(3)).toEqual([{ op: "release", contextId, keepPage: true }]);
      pages.restSession(`session-${contextId}`);
      expect(sent.length).toBe(4);
    });
  }

  test("a pane closed before the turn ends does not leave the app awake", async () => {
    const { pages, sent, registry } = setup({ background: false, working: () => true });
    await pages.ensure(CHAT);
    registry.unregister(CHAT);
    pages.restSession(`session-${CHAT}`);
    expect(sent.at(-1)).toEqual({ op: "release", contextId: CHAT, keepPage: true });
  });

  test("with no turn running nothing would end a pane's hold, so none is kept", async () => {
    const { pages, sent } = setup({ background: false });
    await pages.ensure(CHAT);
    expect(sent.slice(1)).toEqual([{ op: "release", contextId: CHAT, keepPage: true }]);
    expect(pages.ensure(CHAT)).toBeNull();
    expect(sent.length).toBe(2);
  });

  test("a page that does not come is let go, and only that page is not asked again", async () => {
    const { pages, ops } = setup({ mute: [CTX] });
    await pages.ensure(CTX);
    expect(ops()).toEqual([`host ${CTX}`, `release ${CTX}`]);
    expect(pages.ensure(CTX)).toBeNull();
    await pages.ensure(OTHER);
    expect(ops().at(-1)).toBe(`host ${OTHER}`);
  });

  test("the end of the agent's turn puts its pages to rest, not away, and nobody else's", async () => {
    const { pages, ops } = setup();
    await pages.ensure(CTX);
    await pages.ensure(OTHER);
    pages.restSession(`session-${CTX}`);
    expect(ops().slice(2)).toEqual([`rest ${CTX}`]);
    // Archived while it waits: closed at once all the same.
    pages.release(CTX);
    expect(ops().slice(3)).toEqual([`release ${CTX}`]);
  });

  test("a turn that starts again asks for the page it left, even at once", async () => {
    const { pages, ops, registry } = setup({ restMaxMs: 20 });
    await pages.ensure(CTX);
    pages.restSession(`session-${CTX}`);
    expect(registry.isDelegated(CTX)).toBe(false);
    await pages.ensure(CTX);
    expect(ops()).toEqual([`host ${CTX}`, `rest ${CTX}`, `host ${CTX}`]);
    // Its wait is over with it: nothing closes the page under the new turn.
    await settle(40);
    expect(ops().length).toBe(3);
  });

  test("a waiting page the app is slow to give back waits again, and is not closed", async () => {
    const mute: string[] = [];
    const { pages, ops } = setup({ mute });
    await pages.ensure(CTX);
    pages.restSession(`session-${CTX}`);
    mute.push(CTX);
    await pages.ensure(CTX);
    expect(ops()).toEqual([`host ${CTX}`, `rest ${CTX}`, `host ${CTX}`, `rest ${CTX}`]);
    pages.release(CTX);
  });

  test("a wait has an end, unless a turn is running by then: that turn's end starts another", async () => {
    let working = true;
    const { pages, sent } = setup({ restMaxMs: 10, working: () => working });
    await pages.ensure(CTX);
    pages.restSession(`session-${CTX}`);
    await settle(30);
    expect(sent.length).toBe(2);
    working = false;
    pages.restSession(`session-${CTX}`);
    await settle(30);
    expect(sent.slice(2)).toEqual([{ op: "rest", contextId: CTX }, { op: "rest", contextId: CTX, expired: true }]);
  });

  test("an archived card's page is let go at once", async () => {
    const { pages, ops } = setup();
    pages.release(CTX);
    expect(ops()).toEqual([]);
    await pages.ensure(CTX);
    pages.release(CTX);
    expect(ops()).toEqual([`host ${CTX}`, `release ${CTX}`]);
  });

  test("a page that outlived the connection keeps the app awake again; a pane with no turn running does not", async () => {
    const { pages, ops, loseLink } = setup();
    await pages.ensure(CTX);
    expect(pages.ensure(CTX)).toBeNull();
    loseLink();
    expect(pages.ensure(CTX)).toBeNull();
    expect(ops()).toEqual([`host ${CTX}`, `hold ${CTX}`]);
    const pane = setup({ background: false });
    pane.registry.register(CTX, () => {}, "pane");
    pane.pages.ensure(CTX);
    expect(pane.sent).toEqual([]);
  });

  test("a release forgets the pane at once instead of waiting for it", () => {
    const registry = createNativeDelegateRegistry();
    registry.register(CTX, () => {}, "host");
    expect(handleNativeDelegationFrame({ type: "release_native_executor" }, CTX, () => {}, registry, "host")).toBe("released");
    expect(registry.isDelegated(CTX)).toBe(false);
    expect(registry.paneState(CTX)).toBeUndefined();
  });

  test("a card's background executor is not an attached pane, a page filed in its chat is", () => {
    const data = { expectsExecutor: true, _nativeDelegate: true };
    expect(hasAttachedPane([{ readyState: 1, data: { ...data, backgroundHost: "card" } }])).toBe(false);
    expect(hasAttachedPane([{ readyState: 1, data: { ...data, backgroundHost: "filed" } }])).toBe(true);
  });
});

describe("two desktop apps on one Mac", () => {
  test("only one is asked: the second is refused until the first goes", async () => {
    const link = createBackgroundShellLink();
    let losses = 0;
    link.onClosed(() => { losses++; });
    const first = link.open();
    expect(first.status).toBe(200);
    expect(link.open().status).toBe(409);

    expect(link.send({ op: "release", contextId: CTX })).toBe(true);
    const reader = first.body!.getReader();
    const read = async () => new TextDecoder().decode((await reader.read()).value);
    expect((await read()) + (await read())).toBe(`\n{"op":"release","contextId":"${CTX}"}\n`);

    await reader.cancel();
    expect([link.connected(), losses]).toEqual([false, 1]);
    expect(link.send({ op: "release", contextId: CTX })).toBe(false);
    expect(link.open().status).toBe(200);
  });

  test("a second live background page does not take the commands of the first; a pane does", () => {
    const registry = createNativeDelegateRegistry();
    const join = (seat: ExecutorSeat) => registry.register(CTX, () => {}, seat, (next) => keepsExecutor(seat, next as ExecutorSeat));
    expect(join({ backgroundHost: "card", clientId: "app-1" })).toBe(true);
    expect(join({ backgroundHost: "card", clientId: "app-2" })).toBe(false);
    expect(join({ backgroundHost: "card", clientId: "app-1" })).toBe(true);
    expect(join({ clientId: "app-2" })).toBe(true);
    expect(join({ backgroundHost: "card", clientId: "app-1" })).toBe(false);
  });
});

/** @covers NATDEL-07 */
describe("a native page that exists is woken, never navigated", () => {
  test("a page at rest after its turn is asked back before anything else happens", async () => {
    const { registry, pages, ops } = setup({ restMaxMs: 60_000 });
    await pages.ensure(CHAT);
    pages.restSession(`session-${CHAT}`);
    expect(registry.isDelegated(CHAT)).toBe(false);
    expect(await pages.reclaim(CHAT)).toBe(true);
    expect(registry.isDelegated(CHAT)).toBe(true);
    expect(ops().slice(-1)).toEqual([`host ${CHAT}`]);
    pages.release(CHAT);
  });

  test("a resting page that does not answer in time still counts as there", async () => {
    const mute: string[] = [];
    const { pages } = setup({ restMaxMs: 60_000, mute });
    await pages.ensure(CHAT);
    pages.restSession(`session-${CHAT}`);
    mute.push(CHAT);
    expect(await pages.reclaim(CHAT)).toBe(true);
    pages.release(CHAT);
  });

  test("a pane that dropped is woken while its agent works", async () => {
    const { registry, pages, ops } = setup({ background: false, working: () => true });
    registry.register(CHAT, () => {}, "pane");
    registry.drop(CHAT, "pane");
    expect(await pages.reclaim(CHAT)).toBe(true);
    expect(ops()).toEqual([`hold ${CHAT}`]);
    registry.unregister(CHAT);
  });

  test("with no page anywhere there is nothing to protect", async () => {
    expect(await setup({ connected: false }).pages.reclaim(CHAT)).toBe(false);
    expect(await setup({ mute: [CHAT] }).pages.reclaim(CHAT)).toBe(false);
  });
});
