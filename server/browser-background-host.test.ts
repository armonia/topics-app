/** @covers NATDEL-06 */
import { describe, expect, test } from "bun:test";
import {
  createBackgroundPages, createBackgroundShellLink, keepsExecutor, type BackgroundOrder, type ExecutorSeat,
} from "./browser-background-host";
import { createNativeDelegateRegistry, handleNativeDelegationFrame } from "./browser-native-delegate";
import { hasAttachedPane } from "./browser-viewer-count";

const CTX = "task-1234abcd-a9999";
const OTHER = "task-5678abcd-a9999";

function setup(opts: { connected?: boolean; mute?: string[]; background?: boolean } = {}) {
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

  test("asks nothing without a desktop app, or for a chat tab", async () => {
    const none = setup({ connected: false });
    expect(none.pages.ensure(CTX)).toBeNull();
    const chat = setup();
    expect(chat.pages.ensure("topic-1")).toBeNull();
    expect([...none.sent, ...chat.sent]).toEqual([]);
  });

  test("a page that does not come is let go, and only that page is not asked again", async () => {
    const { pages, ops } = setup({ mute: [CTX] });
    await pages.ensure(CTX);
    expect(ops()).toEqual([`host ${CTX}`, `release ${CTX}`]);
    expect(pages.ensure(CTX)).toBeNull();
    await pages.ensure(OTHER);
    expect(ops().at(-1)).toBe(`host ${OTHER}`);
  });

  test("the end of the agent's turn lets its pages go at once, and nobody else's", async () => {
    const { pages, ops } = setup();
    await pages.ensure(CTX);
    await pages.ensure(OTHER);
    pages.releaseSession(`session-${CTX}`);
    expect(ops().slice(2)).toEqual([`release ${CTX}`]);
    pages.releaseSession(`session-${CTX}`);
    expect(ops().length).toBe(3);
  });

  test("an archived card's page is let go at once", async () => {
    const { pages, ops } = setup();
    pages.release(CTX);
    expect(ops()).toEqual([]);
    await pages.ensure(CTX);
    pages.release(CTX);
    expect(ops()).toEqual([`host ${CTX}`, `release ${CTX}`]);
  });

  test("a page that outlived the connection keeps the app awake again; a real pane does not", async () => {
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
