/** @covers TURN-CEILING-04 */
import { describe, expect, test } from "bun:test";
import { createPreviewIdle, PREVIEW_IDLE_MS } from "./preview-idle";
import { holdPreviewPort } from "../lib/preview-standby";

function rig() {
  const state = { now: 0, visitor: false as boolean | null, closed: [] as string[], woken: [] as string[], onRequest: null as (() => void) | null };
  const live = new Map([["card", { port: 3400 }]]);
  const idle = createPreviewIdle({
    deps: {
      now: () => state.now,
      hasVisitor: async () => state.visitor,
      standby: (_port, onRequest) => { state.onRequest = onRequest; return { stop: () => { state.onRequest = null; } }; },
    },
    live,
    log: () => {},
    teardown: async (id) => { state.closed.push(id); live.delete(id); },
    wake: async (id) => { state.woken.push(id); },
  });
  return { state, idle };
}

describe("a preview nobody opens goes to sleep", () => {
  test("after half an hour it closes, its port is held, and a request wakes it", async () => {
    const { state, idle } = rig();
    await idle.sweep();
    state.now += PREVIEW_IDLE_MS;
    await idle.sweep();
    expect(state.closed).toEqual(["card"]);
    expect(idle.ports()).toEqual([3400]);
    state.onRequest!();
    expect(state.woken).toEqual(["card"]);
    expect(idle.release("card")).toBe(3400);
    expect(idle.ports()).toEqual([]);
  });

  test("a visitor, or connections that cannot be read, keep it up", async () => {
    for (const visitor of [true, null]) {
      const { state, idle } = rig();
      await idle.sweep();
      state.visitor = visitor;
      state.now += PREVIEW_IDLE_MS * 2;
      await idle.sweep();
      expect(state.closed).toEqual([]);
    }
  });

  test("the standby listener answers with a page that reloads, and asks once", async () => {
    const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = probe.port!;
    probe.stop(true);
    let asked = 0;
    const standby = holdPreviewPort(port, () => { asked++; })!;
    try {
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        expect(res.status).toBe(503);
        expect(res.headers.get("x-preview-standby")).toBe("1");
        expect(await res.text()).toContain("location.reload()");
      }
      await Bun.sleep(200);
      expect(asked).toBe(1);
    } finally { standby.stop(); }
  });
});
