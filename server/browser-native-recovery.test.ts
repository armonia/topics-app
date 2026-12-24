/**
 * A native pane no window shows, driven through the real tool dispatcher.
 *
 * @covers NATDEL-05
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowserBridgeRouter } from "./routes/browser-bridge";
import { callBrowserBridge } from "./mcp/browser-pane-tools";
import type { AppContext } from "./types";
import { nativeDelegateRegistry, createNativeDelegateRegistry } from "./browser-native-delegate";
import { dispatchBrowserToolCallByContext } from "./browser-tool-dispatcher";
import type { BrowserService } from "./browser-service";

const service = {} as BrowserService;
const PNG = Buffer.from("png").toString("base64");

// The registry is one per process: a pane left in it shows up in other files' tab lists.
const used = new Set<string>();
const DEFAULT_WAIT = nativeDelegateRegistry.returnTimeoutMs;
afterEach(() => {
  for (const id of used) nativeDelegateRegistry.unregister(id);
  used.clear();
  nativeDelegateRegistry.returnTimeoutMs = DEFAULT_WAIT;
});

/** An executor socket that answers every op, the way the parked pane does. */
function fakePane(contextId: string, opts: { silentOn?: string } = {}) {
  const socket = {};
  used.add(contextId);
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

  test("the wait outlasts the returns measured in production, within the request's 45s", () => {
    const wait = createNativeDelegateRegistry().returnTimeoutMs;
    expect(wait).toBeGreaterThan(32_000);
    expect(wait).toBeLessThan(45_000);
  });

  test("two calls waiting on the same pane are both told", async () => {
    const pane = fakePane("rec-two");
    nativeDelegateRegistry.drop("rec-two", pane.socket);
    const both = [call("rec-two", "browser_eval"), call("rec-two", "browser_screenshot")];
    fakePane("rec-two");
    for (const out of await Promise.all(both)) expect(out.pane_note).toContain("reconnected");
  });

  test("a pane that never returns takes no action, on any later call either", async () => {
    nativeDelegateRegistry.returnTimeoutMs = 10;
    const pane = fakePane("rec-lost");
    nativeDelegateRegistry.drop("rec-lost", pane.socket);
    for (const tool of ["browser_act", "browser_act", "browser_eval"]) {
      expect((await call("rec-lost", tool)).error).toContain("was NOT run");
    }
    fakePane("rec-lost");
    expect((await call("rec-lost", "browser_act")).error).toBeUndefined();
  });

  test("a closed pane is not waited for", async () => {
    const r = createNativeDelegateRegistry();
    r.register("closed", () => {}, "b");
    r.unregister("closed", "b");
    expect(r.paneState("closed")).toBeUndefined();
  });
});

describe("a dropped native pane, through the bridge route", () => {
  const TOKEN = "d".repeat(64);
  let home: string;
  let saved: string | undefined;
  beforeAll(() => {
    saved = process.env.TOPICS_HOME;
    home = mkdtempSync(join(tmpdir(), "pane-recovery-"));
    writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: TOKEN, startedAt: "x" }));
    process.env.TOPICS_HOME = home;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.TOPICS_HOME;
    else process.env.TOPICS_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  });

  // The pane under test belongs to a card: it is reached by explicit contextId.
  const router = createBrowserBridgeRouter(
    {
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      readJSON: (req: Request) => req.json(),
      matchRoute: (path: string, pattern: string) => {
        const want = pattern.split("/");
        const got = path.split("/");
        if (want.length !== got.length) return null;
        if (want.some((part, i) => !part.startsWith(":") && part !== got[i])) return null;
        return Object.fromEntries(want.flatMap((part, i) => (part.startsWith(":") ? [[part.slice(1), got[i]!]] : [])));
      },
      getTopicById: () => null,
      getTopicBySessionKey: () => null,
      loadTopics: () => ({ topics: {} }),
    } as unknown as AppContext,
    {
      getTerminalSessionById: () => undefined,
      taskForTopic: () => null,
      taskByIdPrefix: () => null,
      paneAttachedTo: () => false,
    } as unknown as Parameters<typeof createBrowserBridgeRouter>[1],
    { listContexts: () => [] } as unknown as BrowserService,
  );

  function click(contextId: string, signal?: AbortSignal) {
    const url = new URL("http://topics.test/api/sessions/s/browser/act");
    const req = new Request(url, {
      method: "POST",
      headers: { "x-daemon-token": TOKEN },
      body: JSON.stringify({ contextId }),
      signal,
    });
    return router(req, url, url.pathname, "POST") as Promise<Response>;
  }

  test("an explicit contextId waits for the pane instead of answering 404", async () => {
    const pane = fakePane("task-rec-explicit");
    nativeDelegateRegistry.drop("task-rec-explicit", pane.socket);
    const answer = click("task-rec-explicit");
    await Bun.sleep(20);
    const back = fakePane("task-rec-explicit");
    expect((await answer).status).toBe(200);
    expect(back.ran).toEqual(["browser_act"]);
  });

  test("a stopped request ends the wait and sends nothing when the pane returns", async () => {
    const pane = fakePane("task-rec-stop");
    nativeDelegateRegistry.drop("task-rec-stop", pane.socket);
    const stop = new AbortController();
    const answer = click("task-rec-stop", stop.signal);
    await Bun.sleep(20);
    stop.abort();
    expect(await (await answer).json()).toMatchObject({ error: expect.stringContaining("cancelled") });
    const back = fakePane("task-rec-stop");
    await Bun.sleep(20);
    expect(back.ran).toEqual([]);
  });
});

test("the native engine's Stop drops the browser request itself", async () => {
  const stop = new AbortController();
  let sent: AbortSignal | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent = init.signal ?? undefined;
    return new Response("{}");
  }) as unknown as typeof fetch;
  const args = { baseUrl: "http://topics.test", sessionKey: "topic:s", turnSignal: stop.signal };
  await callBrowserBridge(args as Parameters<typeof callBrowserBridge>[0], {}, "act", fetchImpl);
  stop.abort();
  expect(sent?.aborted).toBe(true);
});
