/**
 * A native pane no window shows, driven through the real tool dispatcher.
 *
 * @covers NATDEL-05
 */
import { describe, expect, test } from "bun:test";
import { nativeDelegateRegistry, createNativeDelegateRegistry } from "./browser-native-delegate";
import { dispatchBrowserToolCallByContext } from "./browser-tool-dispatcher";
import type { BrowserService } from "./browser-service";

const service = {} as BrowserService;
const PNG = Buffer.from("png").toString("base64");

/** An executor socket that answers every op, the way the parked pane does. */
function fakePane(contextId: string, opts: { silentOn?: string } = {}) {
  const socket = {};
  const ran: string[] = [];
  nativeDelegateRegistry.register(
    contextId,
    (msg) => {
      ran.push(msg.tool);
      if (msg.tool === opts.silentOn) return;
      const result = msg.tool === "browser_screenshot" ? { data: PNG } : { ok: true };
      queueMicrotask(() => nativeDelegateRegistry.resolveOp({ opId: msg.opId, result }, socket));
    },
    socket,
  );
  return { socket, ran };
}

const call = (contextId: string, tool: string) =>
  dispatchBrowserToolCallByContext(tool, {}, contextId, service) as Promise<Record<string, unknown>>;

const TOOLS = ["browser_act", "browser_eval", "browser_screenshot"];

describe("a dropped native pane", () => {
  test("20 commands in a row, with a drop half way, none fails", async () => {
    let pane = fakePane("rec-20");
    for (let i = 0; i < 20; i++) {
      if (i === 10) {
        nativeDelegateRegistry.drop("rec-20", pane.socket);
        setTimeout(() => { pane = fakePane("rec-20"); }, 20);
      }
      const out = await call("rec-20", TOOLS[i % TOOLS.length]!);
      expect(out.error).toBeUndefined();
      expect(typeof out.pane_note === "string").toBe(i === 10);
    }
  });

  test("a click in flight is not sent twice, and the next call succeeds", async () => {
    const first = fakePane("rec-click", { silentOn: "browser_act" });
    const click = call("rec-click", "browser_act");
    await Bun.sleep(5); // the op is on the wire
    nativeDelegateRegistry.drop("rec-click", first.socket);
    expect((await click).error).toContain("may or may not have run");
    const second = fakePane("rec-click");
    expect((await call("rec-click", "browser_eval")).error).toBeUndefined();
    expect(second.ran).toEqual(["browser_eval"]);
  });

  test("a screenshot in flight runs again on the returned pane", async () => {
    const first = fakePane("rec-shot", { silentOn: "browser_screenshot" });
    const shot = call("rec-shot", "browser_screenshot");
    await Bun.sleep(5); // the op is on the wire
    nativeDelegateRegistry.drop("rec-shot", first.socket);
    fakePane("rec-shot");
    expect((await shot).format).toBe("png");
  });

  test("a pane that never returns is waited for once; a closed one, never", async () => {
    const r = createNativeDelegateRegistry({ returnTimeoutMs: 10 });
    r.register("gone", () => {}, "a");
    r.drop("gone", "a");
    await r.awaitReturn("gone");
    expect(r.takeNotice("gone")).toBe("gone");
    expect(r.dropCount("gone")).toBe(1);
    r.register("closed", () => {}, "b");
    r.unregister("closed", "b");
    expect(r.dropCount("closed")).toBe(0);
  });
});
