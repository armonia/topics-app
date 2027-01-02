/**
 * The shipped service worker answers a navigation with the browser's own request
 * (navigation preload), and keeps its retries and its offline copy.
 * @covers OSLINK-02 SWCACHE-01
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const SW_SOURCE = readFileSync(join(import.meta.dir, "..", "..", "client", "public", "sw.js"), "utf-8");
const WAITS = JSON.parse(/^const RETRY_DELAYS_MS = (\[[\d,\s]+\]);/m.exec(SW_SOURCE)![1]) as number[];

const LINK = "https://topics.test/tab/panel/board";
const SHELL = "https://topics.test/";

/** The page of one bundle, as the server sends it. */
const pageOf = (rev: string | null, body = `page ${rev}`) =>
  new Response(body, { headers: rev === null ? {} : { "X-Bundle-Rev": rev } });

function loadWorker(network: (url: string) => Promise<Response>, options: {
  navigationPreload?: { enable: () => Promise<void> };
  kept?: Response;
} = {}) {
  const handlers = new Map<string, (event: unknown) => void>();
  const fetched: string[] = [];
  const stored = new Map<string, Response>(options.kept ? [[SHELL, options.kept]] : []);
  const self = {
    addEventListener: (type: string, handler: (event: unknown) => void) => { handlers.set(type, handler); },
    location: { origin: "https://topics.test" },
    registration: { navigationPreload: options.navigationPreload },
  };
  const match = async (key: Request) => stored.get(key.url)?.clone();
  // Like the real one: all the answers are good, or none is stored.
  const addAll = async (paths: string[]) => {
    const got = await Promise.all(paths.map(async (path) => {
      const url = new URL(path, SHELL).href;
      const response = await fetchFake({ url });
      if (!response.ok) throw new TypeError(`${url} answered ${response.status}`);
      return [url, response] as const;
    }));
    for (const [url, response] of got) stored.set(url, response);
  };
  const caches = {
    open: async () => ({ match, addAll, put: async (key: Request, response: Response) => { stored.set(key.url, response); } }),
    match,
    keys: async () => [],
    delete: async () => true,
  };
  const fetchFake = (request: Request | { url: string }) => { fetched.push(request.url); return network(request.url); };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- running the shipped file is the point
  new Function("self", "caches", "clients", "fetch", "setTimeout", SW_SOURCE)(
    self, caches, {}, fetchFake, (done: () => void) => queueMicrotask(done));

  /** `background` is what the event stays alive for after the page has its answer. */
  function navigate(preloadResponse: Promise<Response | undefined>) {
    let answer: Promise<Response> | undefined;
    const background: Promise<unknown>[] = [];
    handlers.get("fetch")!({
      request: { url: LINK, method: "GET", mode: "navigate" },
      preloadResponse,
      respondWith: (response: Promise<Response>) => { answer = response; },
      waitUntil: (work: Promise<unknown>) => { background.push(work); },
    });
    return { answer: answer!, background: Promise.all(background) };
  }
  async function lifecycle(type: "install" | "activate") {
    const pending: Promise<unknown>[] = [];
    handlers.get(type)!({ waitUntil: (work: Promise<unknown>) => { pending.push(work); } });
    await Promise.all(pending);
  }
  const offlineCopy = async () => stored.get(SHELL)?.clone().text();
  const storedPaths = () => [...stored.keys()].map((url) => new URL(url).pathname).sort();
  return { fetched, lifecycle, navigate, offlineCopy, storedPaths };
}

const down = () => Promise.reject(new Error("connection refused"));

describe("service worker: navigations and preload", () => {
  test("activation turns preload on, and an engine without it still activates", async () => {
    for (const supported of [true, false]) {
      let enabled = 0;
      const { lifecycle } = loadWorker(down, supported ? { navigationPreload: { enable: async () => { enabled += 1; } } } : {});
      await lifecycle("activate");
      expect(enabled).toBe(supported ? 1 : 0);
    }
  });

  test("the browser's own answer goes back untouched: WebKit asks again for one that was read", async () => {
    const { navigate, fetched } = loadWorker(async () => pageOf("one"));
    const own = pageOf("one", "own request");
    const reads: string[] = [];
    for (const method of ["clone", "blob", "text", "arrayBuffer", "bytes", "json", "formData"] as const) {
      const real = own[method].bind(own);
      Object.assign(own, { [method]: () => { reads.push(method); return real(); } });
    }
    const { answer, background } = navigate(Promise.resolve(own));
    expect(await answer).toBe(own);
    await background;
    expect(reads).toEqual([]);
    expect(own.bodyUsed).toBe(false);
    expect(fetched).not.toContain(LINK);
  });

  test("the offline copy is renewed when the opened bundle changed, never when it is the same or has no name", async () => {
    const cases = [
      { kept: "one", opened: "one", asked: [] },
      { kept: "one", opened: "two", asked: [SHELL] },
      { kept: null, opened: "two", asked: [SHELL] },
      { kept: "one", opened: null, asked: [] },
      { kept: null, opened: null, asked: [] },
      { kept: undefined, opened: "two", asked: [SHELL] },
    ];
    for (const { kept, opened, asked } of cases) {
      const worker = loadWorker(async () => pageOf(opened, "from the server"), kept === undefined ? {} : { kept: pageOf(kept, "kept") });
      const { answer, background } = worker.navigate(Promise.resolve(pageOf(opened)));
      await answer;
      await background;
      expect({ kept, opened, asked: worker.fetched, copy: await worker.offlineCopy() })
        .toEqual({ kept, opened, asked, copy: asked.length ? "from the server" : "kept" });
    }
  });

  test("the page waits for no copy, and a copy that fails leaves the one before", async () => {
    const stuck = loadWorker(() => new Promise(() => {}));
    expect(await (await stuck.navigate(Promise.resolve(pageOf("one"))).answer).text()).toBe("page one");

    for (const network of [down, async () => new Response("starting", { status: 503 })]) {
      const worker = loadWorker(network, { kept: pageOf("one") });
      const { answer, background } = worker.navigate(Promise.resolve(pageOf("two")));
      expect(await (await answer).text()).toBe("page two");
      await background;
      expect(await worker.offlineCopy()).toBe("page one");
    }
  });

  test("installing keeps nothing: the lazy chunks of the first visit never went through the worker", async () => {
    const worker = loadWorker(async () => pageOf("one"));
    await worker.lifecycle("install");
    expect({ asked: worker.fetched, kept: worker.storedPaths() }).toEqual({ asked: [], kept: [] });
  });

  test("a bundle published after the page was opened is not kept: nobody has loaded its chunks", async () => {
    const worker = loadWorker(async () => pageOf("three"), { kept: pageOf("one") });
    const { answer, background } = worker.navigate(Promise.resolve(pageOf("two")));
    await answer;
    await background;
    expect(await worker.offlineCopy()).toBe("page one");
  });

  test("the old copy served with the server down is not a reason to ask again", async () => {
    // A copy left by the worker before this one carries no bundle name.
    const { navigate, fetched } = loadWorker(down, { kept: pageOf(null, "old copy") });
    const { answer, background } = navigate(Promise.resolve(undefined));
    expect(await (await answer).text()).toBe("old copy");
    await background;
    expect(fetched).toEqual([LINK, ...WAITS.map(() => LINK)]);
  });

  // Twice the same file: `cache.addAll` refuses a list with a duplicate.
  const APP = '<link href="/assets/a.css"><link href="/assets/a.js"><script src="/boot.js"></script><script src="/assets/a.js"></script><img src="/icons/i.png">';
  const FILES = ["/assets/a.css", "/assets/a.js", "/boot.js"];

  test("the offline copy holds every script and style of the page, or stays the one before", async () => {
    const app = (broken?: string, how: () => Promise<Response> = down) => async (url: string) => {
      if (url === SHELL) return pageOf("two", APP);
      return new URL(url).pathname === broken ? how() : new Response("file");
    };
    const open = async (worker: ReturnType<typeof loadWorker>) => {
      const { answer, background } = worker.navigate(Promise.resolve(pageOf("two")));
      await answer;
      await background;
    };
    const first = loadWorker(app());
    await open(first);
    expect(first.storedPaths()).toEqual(["/", ...FILES]);
    expect(await first.offlineCopy()).toBe(APP);

    for (const file of FILES) {
      for (const how of [down, async () => new Response("gone", { status: 404 })]) {
        const never = loadWorker(app(file, how));
        await open(never);
        expect(never.storedPaths()).toEqual([]);

        const renewing = loadWorker(app(file, how), { kept: pageOf("one", "copy of one") });
        await open(renewing);
        expect(renewing.storedPaths()).toEqual(["/"]);
        expect(await renewing.offlineCopy()).toBe("copy of one");
      }
    }
  });

  test("a redirect of `/`, a sign-in page on the same origin, is never the offline copy", async () => {
    const signIn = async () => Object.defineProperty(pageOf("two", "sign in"), "redirected", { value: true });
    const later = loadWorker(signIn, { kept: pageOf("one") });
    const { answer, background } = later.navigate(Promise.resolve(pageOf("two")));
    await answer;
    await background;
    expect(await later.offlineCopy()).toBe("page one");
  });

  test("without preload the worker asks the network itself, and the offline copy is still taken whole", async () => {
    const { navigate, fetched, storedPaths } = loadWorker(async (url) => (url === LINK || url === SHELL ? pageOf("one", APP) : new Response("file")));
    const { answer, background } = navigate(Promise.resolve(undefined));
    expect(await (await answer).text()).toBe(APP);
    await background;
    expect(fetched.slice(0, 2)).toEqual([LINK, SHELL]);
    expect(storedPaths()).toEqual(["/", ...FILES]);
  });

  test("a failed preload is the first attempt: every wait still retries, then the offline copy", async () => {
    const { navigate, fetched } = loadWorker(down, { kept: pageOf("one", "offline copy") });
    expect(await (await navigate(down()).answer).text()).toBe("offline copy");
    expect(fetched).toEqual(WAITS.map(() => LINK));
  });
});
