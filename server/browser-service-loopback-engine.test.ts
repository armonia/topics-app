/**
 * With the browser on the PC, a loopback address that is not tunnelled back
 * (the Topics server's media, a local service on an odd port) used to fail with
 * ERR_SOCKS_CONNECTION_FAILED. The pane must move to an engine on this machine.
 * Both engines are fakes: no browser starts.
 *
 * @covers BROWSER-LOOPBACK-ENGINE-01
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createBrowserService } from "./browser-service";

// Permissive stand-in: any method resolves, `goto`/`title`/`url` are supplied.
function fakeBrowser(label: string, navigationError?: string, log: string[] = []) {
  const stub = (over: Record<string, unknown>): any =>
    new Proxy(over, {
      get: (t, k: string) => (k in t ? t[k] : k === "then" ? undefined : () => stub({})),
    });
  let current = "about:blank";
  const page = stub({
    goto: async (url: string) => {
      log.push(`${label}:${url}`);
      if (navigationError) throw new Error(`page.goto: ${navigationError} at ${url}`);
      current = url;
    },
    url: () => current,
    title: async () => `title from ${label}`,
    on: () => {}, once: () => {}, off: () => {},
    viewportSize: () => ({ width: 1280, height: 800 }),
    isClosed: () => false,
  });
  const context = stub({
    newPage: async () => page,
    close: async () => {},
    storageState: async () => ({ cookies: [], origins: [] }),
    on: () => {}, once: () => {}, off: () => {},
    pages: () => [page],
  });
  return {
    isConnected: () => true,
    on: () => {},
    close: async () => {},
    contexts: () => [],
    version: () => "120.0.0.0",
    newContext: async () => { log.push(`${label}:context`); return context; },
  };
}

describe("browser service: loopback pages with the browser on the PC", () => {
  const original = { executablePath: chromium.executablePath, launch: chromium.launch };
  const env = { HOME: process.env.HOME, CHROMIUM_PATH: process.env.CHROMIUM_PATH, DATA_DIR: process.env.DATA_DIR };
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bs-loop-"));
    process.env.HOME = home;
    process.env.DATA_DIR = home;
    process.env.CHROMIUM_PATH = "/fake/chrome";
  });
  afterEach(() => {
    chromium.executablePath = original.executablePath;
    chromium.launch = original.launch;
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(home, { recursive: true, force: true });
  });

  it("opens http://127.0.0.1:<port> and /api/media on the local engine", async () => {
    const log: string[] = [];
    chromium.launch = (async () => fakeBrowser("local", undefined, log)) as never;
    const service = await createBrowserService({
      remoteEngine: {
        enabled: true,
        connect: async () => fakeBrowser("pc", "net::ERR_SOCKS_CONNECTION_FAILED", log) as never,
      },
    });
    try {
      for (const url of ["http://127.0.0.1:3535/p/x/photo/1", "https://127.0.0.1:3333/api/media?path=a.jpg"]) {
        const r = await service.navigate(`ctx-${url.length}`, url);
        expect(r.error).toBeUndefined();
        expect(r.title).toBe("title from local");
      }
      expect(log.some((l) => l.startsWith("pc:"))).toBe(false);
    } finally {
      await service.close();
    }
  });

  it("keeps a tunnelled dev-server port and the public web on the PC", async () => {
    const log: string[] = [];
    chromium.launch = (async () => fakeBrowser("local", undefined, log)) as never;
    const service = await createBrowserService({
      remoteEngine: { enabled: true, connect: async () => fakeBrowser("pc", undefined, log) as never },
    });
    try {
      await service.navigate("a", "http://127.0.0.1:5173/");
      await service.navigate("b", "https://example.com/");
      expect(log.filter((l) => !l.endsWith(":context"))).toEqual(["pc:http://127.0.0.1:5173/", "pc:https://example.com/"]);
    } finally {
      await service.close();
    }
  });

  // A phone opening a loopback page: its socket starts the context (screencast,
  // mirror) before the navigation arrives. Built on the PC and rebuilt here, the
  // phone stayed attached to the dead one and saw nothing.
  it("builds the context on the right engine when a viewer declared where it is going", async () => {
    const log: string[] = [];
    const rebuilt: string[] = [];
    chromium.launch = (async () => fakeBrowser("local", undefined, log)) as never;
    const service = await createBrowserService({
      remoteEngine: { enabled: true, connect: async () => fakeBrowser("pc", undefined, log) as never },
      onRebuilt: (id) => rebuilt.push(id),
    });
    try {
      for (let i = 0; i < 20; i++) {
        const id = `phone-${i}`;
        service.expectUrl(id, "http://127.0.0.1:3333/p");
        await service.getOrCreate(id);
        await service.navigate(id, "http://127.0.0.1:3333/p");
        await service.destroyContext(id);
      }
      expect(log.filter((l) => l.startsWith("pc:"))).toEqual([]);
      expect(rebuilt).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("tells the viewers when a live context has to move to this machine", async () => {
    const log: string[] = [];
    const rebuilt: string[] = [];
    chromium.launch = (async () => fakeBrowser("local", undefined, log)) as never;
    const service = await createBrowserService({
      remoteEngine: { enabled: true, connect: async () => fakeBrowser("pc", undefined, log) as never },
      onRebuilt: (id) => rebuilt.push(id),
    });
    try {
      await service.getOrCreate("moving");
      await service.navigate("moving", "http://127.0.0.1:3333/p");
      expect(rebuilt).toEqual(["moving"]);
      expect(log.filter((l) => !l.includes("context"))).toEqual(["local:http://127.0.0.1:3333/p"]);
      // A second navigation is already where it should be.
      await service.navigate("moving", "http://127.0.0.1:3333/q");
      expect(rebuilt).toEqual(["moving"]);
    } finally {
      await service.close();
    }
  });
});
