/** @covers NATDEL-06 */
import { describe, expect, test } from "bun:test";
import { createBackgroundPaneRequester, type BackgroundHostSocket } from "./browser-background-host";
import { createNativeDelegateRegistry, handleNativeDelegationFrame } from "./browser-native-delegate";
import { hasAttachedPane } from "./browser-viewer-count";

const CTX = "task-1234abcd-a9999";

function setup(opts: { platform?: string; answers?: boolean; desktopShell?: boolean } = {}) {
  const registry = createNativeDelegateRegistry();
  const sent: unknown[] = [];
  let clock = 0;
  const shell: BackgroundHostSocket = {
    readyState: 1,
    data: { desktopShell: opts.desktopShell ?? true },
    send(payload) {
      sent.push(JSON.parse(payload));
      if (opts.answers !== false) registry.register(CTX, () => {}, "host");
    },
  };
  const ensure = createBackgroundPaneRequester({
    registry,
    sockets: () => [shell],
    platform: opts.platform ?? "darwin",
    urlFor: () => "https://example.com/",
    waitMs: 30,
    pollMs: 1,
    now: () => (clock += 5),
  });
  return { registry, sent, ensure };
}

describe("background native pane for a card tab", () => {
  test("asks the desktop app and returns once the context has an executor", async () => {
    const { registry, sent, ensure } = setup();
    await Promise.all([ensure(CTX), ensure(CTX)]);
    expect(sent).toEqual([{ type: "browser:host-background", contextId: CTX, url: "https://example.com/" }]);
    expect(registry.isDelegated(CTX)).toBe(true);
  });

  test("asks nothing off macOS, without a desktop app, or for a chat tab", async () => {
    for (const s of [setup({ platform: "linux" }), setup({ desktopShell: false })]) {
      await s.ensure(CTX);
      expect(s.sent).toEqual([]);
    }
    const chat = setup();
    await chat.ensure("topic-1");
    expect(chat.sent).toEqual([]);
  });

  test("an app that never answers is waited for once, not on every call", async () => {
    const { sent, ensure } = setup({ answers: false });
    await ensure(CTX);
    await ensure(CTX);
    expect(sent.length).toBe(1);
  });

  test("a release forgets the pane at once instead of waiting for it", () => {
    const registry = createNativeDelegateRegistry();
    registry.register(CTX, () => {}, "host");
    expect(handleNativeDelegationFrame({ type: "release_native_executor" }, CTX, () => {}, registry, "host")).toBe("released");
    expect(registry.isDelegated(CTX)).toBe(false);
    expect(registry.paneState(CTX)).toBeUndefined();
  });

  test("a background executor is not an attached pane", () => {
    const data = { expectsExecutor: true, _nativeDelegate: true, backgroundHost: true };
    expect(hasAttachedPane([{ readyState: 1, data }])).toBe(false);
  });
});
