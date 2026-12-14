/**
 * Stale-while-revalidate behind the machine panels: instant answers, one refresh, a hung source never blocks.
 * @covers HUBBR-08
 */
import { describe, expect, test } from "bun:test";
import { createStaleCache } from "./stale-cache";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("createStaleCache", () => {
  test("an expired key answers at once with the old value marked stale, then refreshes behind", async () => {
    let t = 0;
    let n = 0;
    const c = createStaleCache({ ttlMs: 10, timeoutMs: 5_000, firstWaitMs: 100, now: () => t, load: async () => { n++; await sleep(300); return n; } });
    expect((await c.get("k")).value).toBe(1);
    t = 50;
    const start = performance.now();
    const r = await c.get("k");
    const took = performance.now() - start;
    expect(r).toEqual({ value: 1, stale: true, ageMs: 50 });
    // Before: an expired read waited the whole 300 ms load.
    expect(took).toBeLessThan(20);
    await sleep(350);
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
    const start = performance.now();
    const [slow, fast] = await Promise.all([c.get("slow"), c.get("fast")]);
    expect(performance.now() - start).toBeLessThan(20);
    expect(slow).toEqual({ value: "slow@0", stale: true, ageMs: 100 });
    expect(fast.value).toBe("fast@0");
    await sleep(120);
    // The hung load timed out: slot freed, old value kept and its age growing.
    t = 200;
    expect((await c.get("slow")).value).toBe("slow@0");
    expect((await c.get("fast")).value).toBe("fast@100");
  });

  test("cold start waits at most firstWaitMs, then answers with the fallback and fills in later", async () => {
    const c = createStaleCache({ ttlMs: 1_000, timeoutMs: 5_000, firstWaitMs: 50, fallback: () => "loading", load: async () => { await sleep(200); return "ready"; } });
    const start = performance.now();
    const r = await c.get("k");
    const took = performance.now() - start;
    expect(r).toEqual({ value: "loading", stale: true, ageMs: null });
    expect(took).toBeGreaterThanOrEqual(45);
    expect(took).toBeLessThan(120);
    await sleep(200);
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
