/**
 * Stale-while-revalidate behind the machine panels: instant answers, one refresh, a hung source never blocks.
 * @covers HUBBR-08
 */
import { describe, expect, test } from "bun:test";
import { createStaleCache } from "./stale-cache";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * NO CLOCK in the "answers at once" cases: a 20 ms stopwatch failed on a stall of the machine, not of the cache. What is
 * checked is the order of events: the read comes back while the load it must not wait for is still held shut. A cache
 * that waits for that load never comes back, and the read loses the race against a few dozen turns of the loop.
 */
const NOT_ANSWERED = Symbol("not answered");
const answeredBeforeTheLoad = <T>(read: Promise<T>): Promise<T | typeof NOT_ANSWERED> =>
  Promise.race([read, (async (): Promise<typeof NOT_ANSWERED> => { for (let i = 0; i < 50; i++) await sleep(0); return NOT_ANSWERED; })()]);
const gate = () => { let open!: () => void; const shut = new Promise<void>((r) => { open = r; }); return { shut, open }; };

describe("createStaleCache", () => {
  test("an expired key answers at once with the old value marked stale, then refreshes behind", async () => {
    let t = 0;
    let n = 0;
    let finished = 0;
    let hold: Promise<void> | null = null;
    const c = createStaleCache({ ttlMs: 10, timeoutMs: 5_000, firstWaitMs: 100, now: () => t, load: async () => { n++; if (hold) await hold; finished++; return n; } });
    expect((await c.get("k")).value).toBe(1);
    t = 50;
    const slow = gate();
    hold = slow.shut;
    const r = await answeredBeforeTheLoad(c.get("k"));
    // Before: an expired read waited the whole load.
    expect(r).toEqual({ value: 1, stale: true, ageMs: 50 });
    expect(finished).toBe(1);
    slow.open();
    for (let i = 0; i < 50 && finished < 2; i++) await sleep(0);
    expect((await c.get("k")).value).toBe(2);
  });

  test("N concurrent readers on an expired key start one refresh", async () => {
    let t = 0;
    let loads = 0;
    const c = createStaleCache({ ttlMs: 10, timeoutMs: 5_000, firstWaitMs: 100, now: () => t, load: async () => { loads++; await sleep(30); return loads; } });
    await c.get("k");
    t = 100;
    const reads = await Promise.all(Array.from({ length: 50 }, () => c.get("k")));
    expect(reads.every((r) => r.stale && r.value === 1)).toBe(true);
    await sleep(60);
    expect(loads).toBe(2);
  });

  test("a hung key keeps its old value and does not slow the others", async () => {
    let t = 0;
    let hang = false;
    const c = createStaleCache<string, string>({
      ttlMs: 10, timeoutMs: 80, firstWaitMs: 100, now: () => t,
      load: (k) => (k === "slow" && hang ? new Promise<string>(() => {}) : Promise.resolve(`${k}@${t}`)),
    });
    await c.get("slow");
    await c.get("fast");
    hang = true;
    t = 100;
    const both = await answeredBeforeTheLoad(Promise.all([c.get("slow"), c.get("fast")]));
    expect(both).not.toBe(NOT_ANSWERED);
    const [slow, fast] = both as Awaited<ReturnType<typeof c.get>>[];
    expect(slow).toEqual({ value: "slow@0", stale: true, ageMs: 100 });
    expect(fast!.value).toBe("fast@0");
    await sleep(120);
    // The hung load timed out: slot freed, old value kept and its age growing.
    t = 200;
    expect((await c.get("slow")).value).toBe("slow@0");
    expect((await c.get("fast")).value).toBe("fast@100");
  });

  test("cold start waits at most firstWaitMs, then answers with the fallback and fills in later", async () => {
    let finished = false;
    const slow = gate();
    const c = createStaleCache({ ttlMs: 1_000, timeoutMs: 60_000, firstWaitMs: 50, fallback: () => "loading", load: async () => { await slow.shut; finished = true; return "ready"; } });
    // timeoutMs far past the test's own limit: a cache that waits for the held load hangs here and fails by timeout.
    const start = performance.now();
    const r = await c.get("k");
    const took = performance.now() - start;
    expect(r).toEqual({ value: "loading", stale: true, ageMs: null });
    // It answered while the load was still shut: it did not wait for it. (A lower bound only: a stall makes a wait longer, never shorter.)
    expect(finished).toBe(false);
    expect(took).toBeGreaterThanOrEqual(45);
    slow.open();
    for (let i = 0; i < 50 && !finished; i++) await sleep(0);
    expect((await c.get("k")).value).toBe("ready");
  });

  test("cold start without fallback waits for the load", async () => {
    const c = createStaleCache({ ttlMs: 1_000, timeoutMs: 5_000, firstWaitMs: 10, load: async () => { await sleep(40); return 7; } });
    expect(await c.get("k")).toMatchObject({ value: 7, stale: false });
  });

  test("a failed refresh keeps the previous value", async () => {
    let t = 0;
    let fail = false;
    const c = createStaleCache({ ttlMs: 10, timeoutMs: 1_000, firstWaitMs: 10, now: () => t, load: async () => { if (fail) throw new Error("x"); return "ok"; } });
    await c.get("k");
    fail = true;
    t = 50;
    await c.get("k");
    await sleep(10);
    expect(await c.get("k")).toEqual({ value: "ok", stale: true, ageMs: 50 });
  });
});
