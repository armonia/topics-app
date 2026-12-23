/**
 * The shipped service worker answers a navigation with the browser's own request
 * (navigation preload), and keeps its retries and its offline copy (SWCACHE-01).
 * @covers OSLINK-02
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const SW_SOURCE = readFileSync(join(import.meta.dir, "..", "..", "client", "public", "sw.js"), "utf-8");
const WAITS = JSON.parse(/^const RETRY_DELAYS_MS = (\[[\d,\s]+\]);/m.exec(SW_SOURCE)![1]) as number[];

function loadWorker(network: () => Promise<Response>, navigationPreload?: { enable: () => Promise<void> }) {
  const handlers = new Map<string, (event: unknown) => void>();
  const seen = { fetched: 0, cached: [] as string[] };
  const self = {
    addEventListener: (type: string, handler: (event: unknown) => void) => { handlers.set(type, handler); },
    location: { origin: "https://topics.test" },
    registration: { navigationPreload },
  };
  const caches = {
    open: async () => ({ put: async (key: Request) => { seen.cached.push(key.url); } }),
    match: async () => new Response("offline copy"),
    keys: async () => [],
    delete: async () => true,
  };
  const fetchFake = () => { seen.fetched += 1; return network(); };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- running the shipped file is the point
  new Function("self", "caches", "clients", "fetch", "setTimeout", SW_SOURCE)(
    self, caches, {}, fetchFake, (done: () => void) => queueMicrotask(done));

  async function navigate(preloadResponse: Promise<Response | undefined>): Promise<string> {
    let answer: Promise<Response> | undefined;
    handlers.get("fetch")!({
      request: { url: "https://topics.test/tab/panel/board", method: "GET", mode: "navigate" },
      preloadResponse,
      respondWith: (response: Promise<Response>) => { answer = response; },
    });
    return (await answer!).text();
  }
  return { handlers, navigate, seen };
}

const down = () => Promise.reject(new Error("connection refused"));

describe("service worker: navigations and preload", () => {
  test("activation turns preload on, and an engine without it still activates", async () => {
    for (const supported of [true, false]) {
      let enabled = 0;
      const { handlers } = loadWorker(down, supported ? { enable: async () => { enabled += 1; } } : undefined);
      const pending: Promise<unknown>[] = [];
      handlers.get("activate")!({ waitUntil: (work: Promise<unknown>) => { pending.push(work); } });
      await Promise.all(pending);
      expect(enabled).toBe(supported ? 1 : 0);
    }
  });

  test("the browser's own answer is the page, with no second request, and refreshes the offline copy", async () => {
    const { navigate, seen } = loadWorker(down);
    expect(await navigate(Promise.resolve(new Response("own request")))).toBe("own request");
    expect(seen).toEqual({ fetched: 0, cached: ["https://topics.test/"] });
  });

  test("without preload the worker asks the network itself", async () => {
    const { navigate, seen } = loadWorker(async () => new Response("worker request"));
    expect(await navigate(Promise.resolve(undefined))).toBe("worker request");
    expect(seen.fetched).toBe(1);
  });

  test("a failed preload is the first attempt: every wait still retries, then the offline copy", async () => {
    const { navigate, seen } = loadWorker(down);
    expect(await navigate(down())).toBe("offline copy");
    expect(seen.fetched).toBe(WAITS.length);
  });
});
