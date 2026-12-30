/**
 * The browser the agents leave behind, through the real service: a fake engine,
 * so no browser is launched.
 *
 * @covers BROWSER-REST-01
 * @covers BROWSER-REST-02
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chromium, type Browser } from "playwright-core";
import { testTmpDir } from "../tests/integration/helpers";
import { createBrowserService } from "./browser-service";

const before = process.env.DATA_DIR;
process.env.DATA_DIR = testTmpDir("browser-page-rest");
afterAll(() => { if (before === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = before; });

function fakeBrowser(sent: string[]) {
  const page = {
    on: () => page,
    url: () => "about:blank",
    title: async () => "",
    isClosed: () => false,
    close: async () => {},
    evaluate: async () => { sent.push("evaluate"); return 1; },
  };
  const session = {
    send: async (method: string, params?: { playbackRate?: number }) => {
      if (method === "Animation.setPlaybackRate") sent.push(params!.playbackRate === 0 ? "rest" : "run");
      return { targetInfo: { targetId: "target-1" } };
    },
    on: () => {},
    detach: async () => {},
  };
  const context = {
    newPage: async () => page,
    newCDPSession: async () => session,
    close: async () => {},
    on: () => {},
    addInitScript: async () => {},
    exposeBinding: async () => {},
    storageState: async () => ({ cookies: [], origins: [] }),
  };
  return { contexts: () => [context], newContext: async () => context, close: async () => {}, isConnected: () => true, on: () => {} } as unknown as Browser;
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(5);
};

describe("a page nobody watches", () => {
  test("stops running, and runs again before the next action reaches it", async () => {
    const sent: string[] = [];
    let watchers = 1;
    const svc = await createBrowserService({
      connectOverCDP: async () => fakeBrowser(sent),
      resolveContextOwner: () => ({ watchers }),
      pageRest: { afterMs: 20, sweepMs: 5 },
    });
    try {
      await svc.createContext("rest-1", { engine: "chromium", cdpEndpoint: "ws://e" });
      await Bun.sleep(60);
      expect(sent).not.toContain("rest");
      watchers = 0;
      await until(() => sent.includes("rest"));
      expect(new Set(sent)).toEqual(new Set(["rest"]));
      sent.length = 0;
      await svc.evaluate("rest-1", "1");
      expect(sent.filter((s) => s !== "rest").slice(0, 2)).toEqual(["run", "evaluate"]);
    } finally {
      await svc.close();
    }
  });
});

describe("the second engine, the one for local addresses", () => {
  const original = { executablePath: chromium.executablePath, launch: chromium.launch };
  afterEach(() => Object.assign(chromium, original));

  test("goes to the background band like the first one", async () => {
    chromium.executablePath = () => process.execPath;
    chromium.launch = (async () => fakeBrowser([])) as never;
    const applied: [number, boolean][] = [];
    const svc = await createBrowserService({
      chromiumPath: process.execPath,
      remoteEngine: { enabled: true, connect: async () => null },
      browserPid: async () => [500, 600],
      applyBackground: async (pid, on) => { applied.push([pid, on]); return [pid]; },
    });
    try {
      svc.expectUrl("rest-2", "http://localhost:4321/");
      await svc.createContext("rest-2");
      await until(() => applied.length >= 2);
      expect(applied.slice(0, 2)).toEqual([[500, true], [600, true]]);
    } finally {
      await svc.close();
    }
  });
});
