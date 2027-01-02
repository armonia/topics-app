/**
 * A tab closed while the server is unreachable stays closed after the renderer
 * crashes: the whole boot, twice, on the real modules (bootstrap, local
 * snapshot, reducer, server sync) with a fake server behind `fetch`.
 *
 * The crash is "the page is gone": NO unload handler runs (the fake window
 * registers none), in-memory flags are dropped, and only what localStorage held
 * at that instant survives. That is why this is not a browser test: closing a
 * real page fires `pagehide`, whose teardown flush delivers the close and hides
 * a broken boot push.
 *
 * @covers PANE-STORE-CRASH-01
 */
import { describe, test, expect, beforeEach, afterEach, afterAll, jest } from "bun:test";

const disk = new Map<string, string>();
const storageApi = {
  getItem: (k: string) => disk.get(k) ?? null,
  setItem: (k: string, v: string) => void disk.set(k, v),
  removeItem: (k: string) => void disk.delete(k),
  clear: () => disk.clear(),
};
const globals = globalThis as unknown as { window?: unknown; localStorage?: unknown; fetch: unknown };
const realFetch = globals.fetch;
globals.window = {
  localStorage: storageApi,
  location: { search: "" },
  addEventListener: () => {},
  removeEventListener: () => {},
};
globals.localStorage = storageApi;
afterAll(() => {
  delete globals.window;
  delete globals.localStorage;
  globals.fetch = realFetch;
});

const { bootstrapPaneStore, __stopInitialLoadFallbackForTests } = await import("../bootstrap");
const { __stopServerSyncForTests, __resetInflightForTests } = await import("./syncServer");
const { __resetServerHydratedForTests } = await import("./serverHydrated");
const { __resetSelfEchoForTests } = await import("./selfEcho");
const { PANE_STORE_OWED_KEY } = await import("./storageKeys");
const { usePaneStore } = await import("../store");
const { blankPaneState } = await import("../testSupport");

const CLOSED = "terminal:closed-while-down";
const SIBLING = "terminal:sibling";

type Snapshot = { panes: Record<string, unknown>; groups: Record<string, { paneIds: string[] }> };

/** The server's `pane-store-v2` row, and what reaches it. */
const server = {
  row: null as Snapshot | null,
  seq: 0,
  down: false,
  conflict: false,
  /** False while the server does not answer reads either. */
  answersReads: true,
  /** Every pane-store PUT the client issued, delivered or not. */
  puts: [] as Snapshot[],
};

function fakeFetch(url: string, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
  if (method !== "GET" && server.down) return Promise.reject(new TypeError("Failed to fetch"));
  if (!url.startsWith("/api/ui-state/pane-store-v2")) return json(null);
  if (method === "GET" && !server.answersReads) return Promise.reject(new TypeError("Failed to fetch"));
  if (method === "GET") return json({ value: server.row, server_seq: server.seq, payload_version: 1 });
  server.puts.push(JSON.parse(String(init?.body)) as Snapshot);
  if (server.conflict) return json({ error: "stale_base", server_seq: server.seq }, 409);
  server.row = server.puts.at(-1)!;
  server.seq += 1;
  return json({ server_seq: server.seq });
}

/** Run the fake clock, settling the promise chain behind each timer that fires. */
async function elapse(ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 25) {
    jest.advanceTimersByTime(25);
    for (let i = 0; i < 24; i++) await Promise.resolve();
  }
}

/** What a page loses when it goes: timers, subscriptions, flags, the store. */
async function killPage(): Promise<void> {
  const survives = new Map(disk);
  __stopServerSyncForTests();
  __stopInitialLoadFallbackForTests();
  __resetInflightForTests();
  __resetServerHydratedForTests();
  __resetSelfEchoForTests();
  usePaneStore.setState((draft) => { Object.assign(draft, blankPaneState()); });
  // The local-persistence subscription outlives the "page" in this process:
  // let it write the blank store, then put back the disk the dead page left.
  await elapse(200);
  disk.clear();
  for (const [k, v] of survives) disk.set(k, v);
}

const tabIds = (snapshot: { groups: Record<string, { paneIds: string[] }> }): string[] =>
  snapshot.groups["group:default"]?.paneIds ?? [];

/** Boot, open two tabs, lose the server, close one, wait past every retry. */
async function closeATabWithTheServerDown(): Promise<void> {
  bootstrapPaneStore();
  await elapse(600); // the HTTP fallback hydrates (an absent row is an answer)
  for (const id of [SIBLING, CLOSED]) {
    usePaneStore.getState().dispatch({ type: "OPEN_PANE", payload: { id, type: "terminal", groupId: "group:default" } });
  }
  await elapse(700);
  expect(tabIds(server.row!)).toEqual([SIBLING, CLOSED]);

  server.down = true;
  usePaneStore.getState().dispatch({ type: "CLOSE_PANE", payload: { id: CLOSED, groupId: "group:default", groupIndex: 1 } });
  await elapse(30_000);
  // The server never heard of the close.
  expect(tabIds(server.row!)).toEqual([SIBLING, CLOSED]);
}

/**
 * The page dies, the server comes back, the app is reopened. The row is
 * untouched unless `otherDeviceWrote`, which is the usual crash: the hydrate
 * then carries nothing newer and is dropped, so only the marker can deliver
 * the close.
 */
async function crashAndReopen({ otherDeviceWrote = false } = {}): Promise<void> {
  await killPage();
  server.down = false;
  if (otherDeviceWrote) server.seq += 1;
  server.puts = [];
  bootstrapPaneStore();
}

describe("pane store: a close the server never received survives a crash", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    globals.fetch = fakeFetch;
    Object.assign(server, { row: null, seq: 0, down: false, conflict: false, answersReads: true, puts: [] });
  });
  afterEach(async () => {
    await killPage();
    disk.clear();
    jest.useRealTimers();
  });

  test("the close leaves a durable marker that it is owed to the server", async () => {
    await closeATabWithTheServerDown();
    expect(disk.get(PANE_STORE_OWED_KEY)).toBe("1");
  });

  test("the next boot pushes the local snapshot, only once the server has hydrated it", async () => {
    await closeATabWithTheServerDown();
    server.answersReads = false;
    await crashAndReopen();

    await elapse(2000); // no server answer yet: nothing may be written
    expect(server.puts).toEqual([]);

    server.answersReads = true;
    await elapse(3000);
    expect(server.puts.length).toBe(1);
    expect(tabIds(server.row!)).toEqual([SIBLING]);
    expect(Object.keys(server.row!.panes)).toEqual([SIBLING]);
    expect(disk.get(PANE_STORE_OWED_KEY)).toBeUndefined();
  });

  test("the server's older copy does not bring the closed tab back, and the sibling stays", async () => {
    await closeATabWithTheServerDown();
    // Another device wrote the row without seeing the close: its newer
    // `server_seq` makes the hydrate apply a copy that still holds the tab.
    await crashAndReopen({ otherDeviceWrote: true });
    const seqBeforeHydrate = usePaneStore.getState().lastServerSeq;

    await elapse(525); // the hydrate, before the boot push has left
    // The newer row was applied, not skipped: otherwise this proves nothing.
    expect(usePaneStore.getState().lastServerSeq).toBeGreaterThan(seqBeforeHydrate);
    expect(tabIds(usePaneStore.getState())).toEqual([SIBLING]);
    expect(Object.keys(usePaneStore.getState().panes)).toEqual([SIBLING]);
  });

  test("a 409 answer clears the marker, so the stale snapshot is not pushed again", async () => {
    await closeATabWithTheServerDown();
    server.conflict = true;
    await crashAndReopen();

    await elapse(5000);
    expect(server.puts.length).toBe(1);
    expect(disk.get(PANE_STORE_OWED_KEY)).toBeUndefined();
  });
});
