/**
 * At the page ceiling the service closes a page nobody would miss, and never one
 * somebody watches, drives or has typed into. Fake engine: no browser starts.
 *
 * @covers BROWSER-LIMIT-01
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createBrowserService } from "./browser-service";

const dirty = new Set<number>();

function fakeBrowser() {
  const stub = (over: Record<string, unknown>): any =>
    new Proxy(over, {
      get: (t, k: string) => (k in t ? t[k] : k === "then" ? undefined : () => stub({})),
    });
  let made = 0;
  return {
    isConnected: () => true,
    on: () => {},
    close: async () => {},
    contexts: () => [],
    version: () => "120.0.0.0",
    newContext: async () => {
      const n = made++;
      const frame = { evaluate: async () => dirty.has(n) };
      const page = stub({
        url: () => "about:blank", title: async () => "", on: () => {}, once: () => {}, off: () => {},
        viewportSize: () => ({ width: 1280, height: 800 }), isClosed: () => false, frames: () => [frame],
      });
      return stub({
        newPage: async () => page, close: async () => {}, storageState: async () => ({ cookies: [], origins: [] }),
        on: () => {}, once: () => {}, off: () => {}, pages: () => [page],
      });
    },
  };
}

describe("browser service: the page ceiling", () => {
  const original = chromium.launch;
  const env = { HOME: process.env.HOME, CHROMIUM_PATH: process.env.CHROMIUM_PATH, DATA_DIR: process.env.DATA_DIR };
  const watched = new Set<string>();
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bs-limit-"));
    process.env.HOME = home;
    process.env.DATA_DIR = home;
    process.env.CHROMIUM_PATH = "/fake/chrome";
    chromium.launch = (async () => fakeBrowser()) as never;
    watched.clear();
    dirty.clear();
  });
  afterEach(() => {
    chromium.launch = original;
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(home, { recursive: true, force: true });
  });

  const service = (evictIdleMs = 0) => createBrowserService({
    maxContexts: 2, evictIdleMs, isWatched: (id) => watched.has(id), remoteEngine: { enabled: false, connect: async () => null as never },
  });
  const ids = async (s: Awaited<ReturnType<typeof service>>) => s.listContexts().map((d) => d.id).sort();

  it("closes the page left alone longest to make room", async () => {
    const s = await service();
    try {
      await s.getOrCreate("old");
      await Bun.sleep(5);
      await s.getOrCreate("newer");
      await Bun.sleep(5);
      await s.getOrCreate("third");
      expect(await ids(s)).toEqual(["newer", "third"]);
    } finally { await s.close(); }
  });

  it("keeps a watched page, an agent's page and a page with unsent text", async () => {
    const s = await service();
    try {
      await s.getOrCreate("watched");
      await s.getOrCreate("typed");
      watched.add("watched");
      dirty.add(1);
      await Bun.sleep(5);
      await expect(s.getOrCreate("third")).rejects.toThrow("Max contexts (2) reached");
      dirty.clear();
      s.broadcastAgentActive("typed", true);
      await expect(s.getOrCreate("third")).rejects.toThrow("Max contexts (2) reached");
    } finally { await s.close(); }
  });

  it("keeps a page somebody used a moment ago", async () => {
    const s = await service(60_000);
    try {
      await s.getOrCreate("a");
      await s.getOrCreate("b");
      await expect(s.getOrCreate("c")).rejects.toThrow("Max contexts (2) reached");
    } finally { await s.close(); }
  });
});
