/**
 * Tests for finding #13 — syncServer inflight coalescing.
 *
 * Scope: verify that launching a new PUT for the same key aborts any prior
 * inflight PUT (including its retry chain), and that the retry chain respects
 * AbortSignal so a stale chain can't "win" against a newer snapshot.
 *
 * @covers TAB-SYNC-01
 */
import { describe, test, expect, beforeEach, afterEach, afterAll, jest } from "bun:test";
import { TIME_SLACK_ENV, parseForcedSlack } from "../../../../../shared/test-time-slack";

/**
 * The microtask drain after each virtual timer jump. Firing a debounce or
 * backoff timer only schedules the PUT chain (fetch stub, JSON parse,
 * give-up bookkeeping); the assertions need those links settled, and
 * advancing the clock alone does not run them.
 */
async function flush(): Promise<void> {
  for (let i = 0; i < 24; i++) await Promise.resolve();
}

// Minimal browser-ish globals so the module imports without blowing up under
// bun:test. syncCrossTab is imported by syncServer (for getTabId), and it
// reads `window`/`localStorage` lazily — see selfEcho.test.ts for the model.
type StorageArea = Record<string, string>;
function installFakeWindow(): void {
  const store: StorageArea = Object.create(null);
  const storageApi = {
    getItem: (k: string) => (k in store ? store[k] : null),
    setItem: (k: string, v: string) => {
      store[k] = v;
    },
    removeItem: (k: string) => {
      delete store[k];
    },
    clear: () => {
      for (const k of Object.keys(store)) delete store[k];
    },
  };
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: storageApi,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as unknown as { localStorage: unknown }).localStorage = storageApi;
}
function uninstallFakeWindow(): void {
  delete (globalThis as unknown as { window?: unknown }).window;
  delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
}

installFakeWindow();
// Every afterEach re-installs the fake for the next test; nothing took it down
// once the FILE was done, so `window` + `localStorage` outlived it into the
// next file of the same `bun test` process.
afterAll(() => uninstallFakeWindow());

// Every module comes in through `const { x } = await import(...)`: it is the one
// dynamic-import shape knip can see through (`check:deadcode-blindspots`). A
// destructuring ASSIGNMENT into a `let` declared elsewhere makes the module
// opaque, and every export in it reads as used.
const {
  __getInflightKeys,
  __resetInflightForTests,
  __pushSnapshotForTests,
  __teardownFlushUrlForTests,
  initServerSync,
  __stopServerSyncForTests: stopServerSync,
} = await import("./syncServer");
const { usePaneStore } = await import("../store");
const { PANE_STORE_OWED_KEY } = await import("./storageKeys");

// The literal key the server stores the pane snapshot under (a rename is a wire change).
const PANE_STORE_REMOTE_KEY = "pane-store-v2";
const { __resetSelfEchoForTests } = await import("./selfEcho");
const { dispatchLifecycle } = await import("../../../lib/wsFrameBus");
const { markServerHydrated, __resetServerHydratedForTests: resetServerHydrated } =
  await import("./serverHydrated");

// Record each fetch call + the AbortSignal we received so tests can assert
// the old PUT is cancelled when a new one starts.
interface FetchCall {
  url: string;
  signal: AbortSignal | undefined;
  aborted: boolean;
}
let fetchCalls: FetchCall[];
let originalFetch: typeof fetch | undefined;

/**
 * Install a fetch stub that never resolves (simulates a slow server). Each
 * call records the signal so the test can observe abort propagation.
 */
function installHangingFetch(): void {
  fetchCalls = [];
  originalFetch = (globalThis as unknown as { fetch?: typeof fetch }).fetch;
  (globalThis as unknown as { fetch: unknown }).fetch = (
    url: string,
    init?: { signal?: AbortSignal },
  ): Promise<Response> => {
    const entry: FetchCall = { url, signal: init?.signal, aborted: false };
    fetchCalls.push(entry);
    return new Promise((_resolve, reject) => {
      if (init?.signal) {
        init.signal.addEventListener(
          "abort",
          () => {
            entry.aborted = true;
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true },
        );
      }
      // Never resolve the happy path — the test controls timing via abort.
    });
  };
}

function restoreFetch(): void {
  if (originalFetch !== undefined) {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch;
  } else {
    delete (globalThis as unknown as { fetch?: unknown }).fetch;
  }
}

describe("syncServer — inflight coalescing (finding #13)", () => {
  beforeEach(() => {
    __resetInflightForTests();
    __resetSelfEchoForTests();
    installHangingFetch();
  });
  afterEach(() => {
    __resetInflightForTests();
    restoreFetch();
    uninstallFakeWindow();
    installFakeWindow();
  });

  test(
    "new PUT for the same key aborts the prior inflight PUT",
    async () => {
      // First PUT — snapshot seq 5
      const first = __pushSnapshotForTests(PANE_STORE_REMOTE_KEY, { lastSeq: 5 }, 5);
      // Give the microtask queue a spin so fetch is called.
      await Promise.resolve();
      expect(fetchCalls.length).toBe(1);
      expect(fetchCalls[0].aborted).toBe(false);
      // Inflight Map should hold exactly our key.
      expect(__getInflightKeys()).toContain(PANE_STORE_REMOTE_KEY);

      // Second PUT — snapshot seq 6 (newer)
      const second = __pushSnapshotForTests(PANE_STORE_REMOTE_KEY, { lastSeq: 6 }, 6);
      await Promise.resolve();

      // The first fetch must now be aborted (signal fired → AbortError).
      expect(fetchCalls[0].aborted).toBe(true);
      // A second fetch must have been issued with a different signal.
      expect(fetchCalls.length).toBe(2);
      expect(fetchCalls[1].aborted).toBe(false);
      expect(fetchCalls[0].signal).not.toBe(fetchCalls[1].signal);

      // The first promise resolves silently (AbortError is swallowed).
      await expect(first).resolves.toBeUndefined();

      // Cleanup: abort the second so this test can finish.
      __resetInflightForTests();
      await expect(second).resolves.toBeUndefined();
      // Inflight slot is now empty.
      expect(__getInflightKeys()).toEqual([]);
    },
  );

  test(
    "inflight slot is cleaned up after a PUT completes (success path)",
    async () => {
      // Swap in a fetch that resolves 200 with a server_seq.
      (globalThis as unknown as { fetch: unknown }).fetch = (): Promise<Response> =>
        Promise.resolve(
          new Response(JSON.stringify({ server_seq: 99 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      await __pushSnapshotForTests(PANE_STORE_REMOTE_KEY, { lastSeq: 99 }, 99);
      expect(__getInflightKeys()).toEqual([]);
    },
  );

  test(
    "AbortError from a superseded PUT is swallowed (not counted as failure)",
    async () => {
      const p1 = __pushSnapshotForTests(PANE_STORE_REMOTE_KEY, { lastSeq: 1 }, 1);
      await Promise.resolve();
      // Trigger supersession.
      const p2 = __pushSnapshotForTests(PANE_STORE_REMOTE_KEY, { lastSeq: 2 }, 2);
      await Promise.resolve();
      // p1 must resolve (not reject) even though its fetch aborted.
      await expect(p1).resolves.toBeUndefined();
      // Cleanup p2.
      __resetInflightForTests();
      await expect(p2).resolves.toBeUndefined();
    },
  );
});

/**
 * Compare-and-swap base on the TEARDOWN flush paths.
 *
 * The defect: the server stamps every PUT with a fresh, higher `server_seq`,
 * and the client's HYDRATE gate compares `server_seq` — so a snapshot that is
 * genuinely OLD still outranks everything once written. A tab that slept
 * through another device's edits and then fires `pagehide` drags every other
 * device back in time. `?base=` lets the server refuse that write (409).
 */
describe("syncServer — CAS base on teardown flush", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    __resetInflightForTests();
    __resetSelfEchoForTests();
    usePaneStore.setState((d) => { d.lastServerSeq = 0; });
  });
  afterEach(() => {
    __resetInflightForTests();
    restoreFetch();
    uninstallFakeWindow();
    installFakeWindow();
    jest.useRealTimers();
  });

  test("the teardown URL declares the base seq the tab last saw", () => {
    expect(__teardownFlushUrlForTests(42)).toBe("/api/ui-state/pane-store-v2?base=42");
    // A tab that never saw a server frame declares base 0 — which is exactly
    // what the server reads for a row that does not exist yet.
    expect(__teardownFlushUrlForTests(0)).toBe("/api/ui-state/pane-store-v2?base=0");
  });

  test("a PUT with a base carries it on the query string; one without does not", async () => {
    installHangingFetch();
    void __pushSnapshotForTests(PANE_STORE_REMOTE_KEY, { lastSeq: 1 }, 1, 7);
    await Promise.resolve();
    expect(fetchCalls[0].url).toBe("/api/ui-state/pane-store-v2?base=7");

    __resetInflightForTests();
    void __pushSnapshotForTests(PANE_STORE_REMOTE_KEY, { lastSeq: 2 }, 2);
    await Promise.resolve();
    expect(fetchCalls[1].url).toBe("/api/ui-state/pane-store-v2");
    __resetInflightForTests();
  });

  test("409 is TERMINAL — the stale snapshot is never retried", async () => {
    let calls = 0;
    (globalThis as unknown as { fetch: unknown }).fetch = (): Promise<Response> => {
      calls++;
      return Promise.resolve(
        new Response(JSON.stringify({ error: "stale_base", server_seq: 12 }), { status: 409 }),
      );
    };
    await __pushSnapshotForTests(PANE_STORE_REMOTE_KEY, { lastSeq: 1 }, 1, 3);
    // Exactly one attempt: retrying would re-send the same refused body, and if
    // the row ever settled it would succeed at overwriting fresher state —
    // which is the bug the gate exists to prevent.
    expect(calls).toBe(1);
    expect(__getInflightKeys()).toEqual([]);
  });

  test("a 5xx still retries — only the CAS conflict is terminal", async () => {
    let calls = 0;
    (globalThis as unknown as { fetch: unknown }).fetch = (): Promise<Response> => {
      calls++;
      return Promise.resolve(new Response("boom", { status: 500 }));
    };
    // The whole retry chain runs on the virtual clock: advance until the push settles.
    const p = __pushSnapshotForTests(PANE_STORE_REMOTE_KEY, { lastSeq: 1 }, 1, 3);
    for (let i = 0; i < 200; i++) {
      jest.advanceTimersByTime(25);
      await flush();
    }
    await p;
    expect(calls).toBeGreaterThan(1);
  });

  test("an accepted write advances the base, so the NEXT teardown flush isn't self-blocked", async () => {
    (globalThis as unknown as { fetch: unknown }).fetch = (): Promise<Response> =>
      Promise.resolve(
        new Response(JSON.stringify({ server_seq: 55 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    expect(usePaneStore.getState().lastServerSeq).toBe(0);
    await __pushSnapshotForTests(PANE_STORE_REMOTE_KEY, { lastSeq: 1 }, 1);
    // Our own write never comes back through HYDRATE (the self-echo filter
    // drops it), so without this the base would freeze at the last REMOTE
    // frame and every teardown flush after a local edit would 409 forever.
    expect(usePaneStore.getState().lastServerSeq).toBe(55);
  });

  test("the base only ever moves forward", async () => {
    usePaneStore.setState((d) => { d.lastServerSeq = 90; });
    (globalThis as unknown as { fetch: unknown }).fetch = (): Promise<Response> =>
      Promise.resolve(
        new Response(JSON.stringify({ server_seq: 12 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    await __pushSnapshotForTests(PANE_STORE_REMOTE_KEY, { lastSeq: 1 }, 1);
    expect(usePaneStore.getState().lastServerSeq).toBe(90);
  });
});

/**
 * WHAT A DROPPED SOCKET OWES THE SERVER, AND WHEN IT PAYS IT.
 *
 * On 'close' this middleware cancels everything that has not landed: the
 * debounce timer and any in-flight PUT. Nothing re-armed it, because the
 * comment that promised "the next `lastSeq` tick will re-push" was written
 * when the subscription watched `lastSeq`; it watches `localSeq` now, which
 * only moves on a LOCAL edit. So an edit made in the 500 ms before the drop
 * stayed on the device until the user happened to touch the app again.
 *
 * These tests drive the REAL modules (store, wsFrameBus, syncServer) with a
 * fetch stub, on the timeline of an actual drop: edit, socket dies 100 ms
 * later, socket returns 100 ms after that.
 *
 * @covers TAB-SYNC-01
 */
describe("syncServer — re-arm the push after a WS drop", () => {
  let putCount: number;
  let paneCounter = 0;
  /** Only OUR PUTs. In a shared `bun test` process other middlewares
   *  (tombstoneSync, projectLayoutSync) also listen to the lifecycle bus and
   *  re-push on 'open' through the same stubbed fetch: on CI the unfiltered
   *  count read 6 where this file expected 2. */
  const ourCalls = (): FetchCall[] => fetchCalls.filter((c) => String(c.url).includes(PANE_STORE_REMOTE_KEY));

  // Virtual sleep: each 25 ms step runs on the fake clock, so debounce and
  // retry timers fire instantly. The negative windows ("still exactly 1 PUT"
  // after 200-700 ms) stay the same width, but deterministic.
  const sleep = async (ms: number): Promise<void> => {
    const steps = Math.ceil(ms / 25);
    for (let i = 0; i < steps; i++) {
      jest.advanceTimersByTime(25);
      await flush();
    }
  };

  /**
   * Wait for the THING, not for the clock. The debounce is 500 ms on a quiet
   * machine, but under a loaded fleet the timer itself lands late and a fixed
   * `sleep(600)` then asserts on a push that has not happened yet (card
   * 289391a3: red on the board, green everywhere else). Polling ends the
   * moment the push lands and only spends the budget on the way to a red.
   */
  /*
   * AND THE BUDGET IS SCALED WITH THE MACHINE.
   *
   * The polling above is right, but the ceiling was still a constant sized on
   * a quiet box, and it gives up SILENTLY: when the budget runs out the loop
   * just returns and the assertion reads a push that never landed, blaming
   * the code for what was only a slow machine. That is how "one edit is one
   * PUT" went red in the sharded round on card 30f55ca9 (13m29, plan already
   * reduced) on a diff that does not load this file, and green on its own.
   * The runner measures how far behind the machine is and hands the factor
   * down; see shared/test-time-slack.ts.
   */
  /* `?? 1`: parseForcedSlack answers null when the env is unset, and a missing
   * factor means "this machine is fine", not "wait zero". */
  const SLACK = parseForcedSlack(process.env[TIME_SLACK_ENV]) ?? 1;
  const WAIT_BUDGET_MS = Math.round(10_000 * SLACK);
  /* The per-test ceiling moves with the budget, or the widened wait would just
   * trade a clean red for a timeout at the old 20 s. */
  const TEST_CEILING_MS = Math.round(20_000 * SLACK);

  const waitFor = async (ready: () => boolean, budgetMs = WAIT_BUDGET_MS): Promise<void> => {
    // Same condition, same budget, on the virtual clock: `sleep` advances it,
    // and `flush` lets each fired timer's PUT chain settle before re-checking.
    await flush();
    const steps = Math.ceil(budgetMs / 25);
    for (let i = 0; i < steps && !ready(); i++) await sleep(25);
    if (!ready()) throw new Error(`waited ${budgetMs} ms and the condition never came`);
  };

  /** A local edit: the only thing that moves `localSeq` and arms the debounce. */
  function editLocally(): void {
    paneCounter += 1;
    usePaneStore.getState().dispatch({
      type: "OPEN_PANE",
      payload: { id: `terminal:drop-${paneCounter}`, type: "terminal", groupId: "group:default" },
    });
  }

  /** Fetch stub: every PUT succeeds with a fresh `server_seq`, and is counted. */
  function installCountingFetch(): void {
    putCount = 0;
    originalFetch = (globalThis as unknown as { fetch?: typeof fetch }).fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (url: string): Promise<Response> => {
      if (String(url).includes(PANE_STORE_REMOTE_KEY)) putCount += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ server_seq: 1000 + putCount }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    };
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    __resetInflightForTests();
    __resetSelfEchoForTests();
    installCountingFetch();
    markServerHydrated();
    initServerSync();
    // The lifecycle subscription is registered inside an `await import()`, so
    // it exists a macrotask later, not synchronously after initServerSync().
    // A real sleep or Bun.sleep would hang under fake timers; yielding to the
    // module loader and then sleeping virtually lands the registration.
    await import("node:os");
    await sleep(20);
  });

  afterEach(() => {
    stopServerSync();
    __resetInflightForTests();
    resetServerHydrated();
    restoreFetch();
    uninstallFakeWindow();
    installFakeWindow();
    jest.useRealTimers();
  });

  test("control: with the socket up, one edit is one PUT", async () => {
    editLocally();
    await waitFor(() => putCount >= 1);
    // A short quiet spell after the push: the assertion is "one PUT", not
    // "at least one", so the second one has to have room to NOT happen.
    await sleep(200);
    expect(putCount).toBe(1);
  }, TEST_CEILING_MS);

  test("an edit made just before the drop is pushed on the next open", async () => {
    editLocally();
    await sleep(100);
    dispatchLifecycle("close"); // cancels the debounce armed by the edit
    expect(putCount).toBe(0);
    await sleep(100);
    dispatchLifecycle("open");
    // One DEBOUNCE_MS after the reopen, and only one: the re-arm is a single
    // push, not a replay of everything the session ever cancelled.
    await waitFor(() => putCount >= 1);
    await sleep(200);
    expect(putCount).toBe(1);
  }, TEST_CEILING_MS);

  test("a reconnect after a push that landed does not push again", async () => {
    // Every server restart is a reconnect. Once the edit is on the server, the
    // drop owes nothing and the reopen must not re-send the same snapshot.
    editLocally();
    await waitFor(() => putCount >= 1);
    await sleep(100);
    dispatchLifecycle("close");
    dispatchLifecycle("open");
    await sleep(700);
    expect(putCount).toBe(1);
  }, TEST_CEILING_MS);

  test("an open with nothing owed does not push", async () => {
    // No edit at all: a plain reconnect must stay silent, or every WS blip
    // would write the same snapshot back to the server.
    dispatchLifecycle("close");
    dispatchLifecycle("open");
    await sleep(700);
    expect(putCount).toBe(0);
  });

  /** PUTs to the pane store are refused until `up()`; then they land. */
  function installServerThatComesBack(): { refused: () => number; landed: () => number; up: () => void } {
    restoreFetch();
    let serverUp = false;
    let refused = 0;
    let landed = 0;
    originalFetch = (globalThis as unknown as { fetch?: typeof fetch }).fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (url: string): Promise<Response> => {
      if (!String(url).includes(PANE_STORE_REMOTE_KEY)) return Promise.resolve(new Response("{}", { status: 200 }));
      if (!serverUp) {
        refused += 1;
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      landed += 1;
      return Promise.resolve(new Response(JSON.stringify({ server_seq: 2000 + landed }), { status: 200 }));
    };
    return { refused: () => refused, landed: () => landed, up: () => { serverUp = true; } };
  }

  test("an edit whose PUT gave up while the server was away is pushed on the next open", async () => {
    // The order a server restart produces: the socket drops with nothing owed,
    // then an edit made while the server is gone retries and stops.
    const server = installServerThatComesBack();
    dispatchLifecycle("close");
    editLocally();
    // The first try and its three retries, all refused: the chain is over.
    await waitFor(() => server.refused() >= 4);
    await sleep(100);
    expect(server.refused()).toBe(4);
    server.up();
    dispatchLifecycle("open");
    await waitFor(() => server.landed() >= 1);
    await sleep(200);
    expect(server.landed()).toBe(1);
  }, TEST_CEILING_MS);

  test("a PUT that gave up before the socket noticed is still owed after the drop", async () => {
    // A network that vanishes without closing the socket: the PUTs fail first,
    // and the drop is seen later. The drop must not forget what is owed.
    const server = installServerThatComesBack();
    editLocally();
    await waitFor(() => server.refused() >= 4);
    await sleep(100);
    dispatchLifecycle("close");
    server.up();
    dispatchLifecycle("open");
    await waitFor(() => server.landed() >= 1);
    expect(server.landed()).toBe(1);
  }, TEST_CEILING_MS);

  test("a PUT aborted mid-flight by the drop is re-sent on the next open", async () => {
    restoreFetch();
    installHangingFetch();
    editLocally();
    // Debounce elapsed: the PUT is in flight and hanging.
    await waitFor(() => ourCalls().length >= 1);
    expect(ourCalls().length).toBe(1);
    dispatchLifecycle("close");
    expect(ourCalls()[0].aborted).toBe(true);
    await sleep(100);
    dispatchLifecycle("open");
    await waitFor(() => ourCalls().length >= 2);
    expect(ourCalls().length).toBe(2);
    expect(ourCalls()[1].aborted).toBe(false);
  }, TEST_CEILING_MS);
  test("an edit the server never received is re-pushed after a crash and reboot", async () => {
    // Server away: every PUT fails until the retries give up.
    restoreFetch();
    originalFetch = (globalThis as unknown as { fetch?: typeof fetch }).fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = () => Promise.reject(new Error("down"));
    editLocally();
    const editedPaneId = `terminal:drop-${paneCounter}`;
    // Wait for the thing: the owed marker is written on the edit itself.
    await waitFor(() => localStorage.getItem(PANE_STORE_OWED_KEY) === "1");
    await sleep(5000);
    // The page dies: in-memory flags go, localStorage stays.
    stopServerSync();
    __resetInflightForTests();
    restoreFetch();
    const bodies: string[] = [];
    originalFetch = (globalThis as unknown as { fetch?: typeof fetch }).fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = (url: string, init?: RequestInit): Promise<Response> => {
      if (String(url).includes(PANE_STORE_REMOTE_KEY)) bodies.push(String(init?.body ?? ""));
      return Promise.resolve(
        new Response(JSON.stringify({ server_seq: 2000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    };
    // The boot: the server has hydrated us, sync starts and must find the debt.
    markServerHydrated();
    initServerSync();
    await waitFor(() => bodies.length >= 1);
    expect(bodies.length).toBe(1);
    // The re-push carries the local edit.
    expect(bodies[0]).toContain(editedPaneId);
    // Landed: nothing is owed any more.
    expect(localStorage.getItem(PANE_STORE_OWED_KEY)).toBeNull();
  }, TEST_CEILING_MS);
});
