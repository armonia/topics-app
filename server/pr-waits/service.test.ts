import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "fs";
import { join } from "path";
import { createPrWaits, type PrSnapshot, type PrWakeTarget } from "./service";

// @covers pr-waits: one wake at the outcome, no model turn while waiting
const sql = readFileSync(join(import.meta.dir, "../db/migrations/20261221182438-pr-waits.sql"), "utf8");
const snap = (o: Partial<PrSnapshot>): PrSnapshot => ({ state: "OPEN", mergeCommit: null, inMergeQueue: false, queueState: null, queuePosition: null, ejectedReason: null, checks: "PENDING", ...o });

function setup(initial: PrSnapshot) {
  const db = new Database(":memory:");
  db.exec(sql);
  let current = initial;
  let t = Date.parse("2026-12-21T10:00:00Z");
  const wakes: PrWakeTarget[] = [];
  let modelTurns = 0;
  const waits = createPrWaits({
    db, now: () => new Date(t), chatOpen: () => true,
    read: async () => ({ ok: true, value: current }),
    // A wake is the only way a turn can start: the counter counts the turns the model would run.
    wakeChat: async (target) => { wakes.push(target); modelTurns++; return "done"; },
  });
  return { waits, wakes, turns: () => modelTurns, set: (s: PrSnapshot) => { current = s; }, tick: (ms: number) => { t += ms; } };
}
const mk = (w: ReturnType<typeof setup>, until = "merged") =>
  w.waits.create({ sessionKey: "chat-1", repo: "o/r", prNumber: 7, until, expiresAt: "2026-12-21T12:00:00Z" });

describe("pr waits", () => {
  test("a PR going QUEUED to MERGED wakes the chat exactly once, with zero turns before", async () => {
    const w = setup(snap({ inMergeQueue: true, queueState: "QUEUED", queuePosition: 2 }));
    const wait = mk(w);
    for (let i = 0; i < 5; i++) { await w.waits.sweep(); w.tick(30_000); }
    expect(w.turns()).toBe(0);
    expect(w.waits.get(wait.id)?.lastSeen).toContain("QUEUED");
    w.set(snap({ state: "MERGED", mergeCommit: "abcdef0123456789" }));
    await w.waits.sweep();
    await w.waits.sweep();
    await w.waits.sweep();
    expect(w.wakes.length).toBe(1);
    expect(w.wakes[0]!.ownerId).toBe("chat-1");
    expect(w.wakes[0]!.wakeText).toContain("merged");
    expect(w.wakes[0]!.wakeText).toContain("abcdef012345");
    expect(w.waits.get(wait.id)?.wakeState).toBe("delivered");
  });

  test("dequeued wakes with the queue's last state", async () => {
    const w = setup(snap({ inMergeQueue: true, queueState: "QUEUED" }));
    mk(w, "dequeued");
    await w.waits.sweep();
    expect(w.wakes.length).toBe(0);
    w.set(snap({ ejectedReason: "FAILED_CHECKS" }));
    await w.waits.sweep();
    expect(w.wakes.length).toBe(1);
    expect(w.wakes[0]!.wakeText).toContain("dequeued");
    expect(w.wakes[0]!.wakeText).toContain("FAILED_CHECKS");
  });

  test("checks_done waits for a final rollup", async () => {
    const w = setup(snap({ checks: "PENDING" }));
    mk(w, "checks_done");
    await w.waits.sweep();
    expect(w.wakes.length).toBe(0);
    w.set(snap({ checks: "FAILURE" }));
    await w.waits.sweep();
    expect(w.wakes.length).toBe(1);
    expect(w.wakes[0]!.wakeText).toContain("FAILURE");
  });

  test("the deadline wakes once with the last state seen", async () => {
    const w = setup(snap({}));
    mk(w);
    await w.waits.sweep();
    w.tick(3 * 3_600_000);
    await w.waits.sweep();
    await w.waits.sweep();
    expect(w.wakes.length).toBe(1);
    expect(w.wakes[0]!.wakeText).toContain("deadline");
  });

  test("a cancelled wait never wakes", async () => {
    const w = setup(snap({ state: "MERGED" }));
    const wait = mk(w);
    expect(w.waits.cancel(wait.id)).toBe(true);
    await w.waits.sweep();
    expect(w.wakes.length).toBe(0);
  });

  test("a busy chat keeps the wake owed, and it is delivered once afterwards", async () => {
    const db = new Database(":memory:"); db.exec(sql);
    let verdict: "retry" | "done" = "retry"; let calls = 0;
    const waits = createPrWaits({
      db, chatOpen: () => true, now: () => new Date("2026-12-21T10:00:00Z"),
      read: async () => ({ ok: true, value: snap({ state: "MERGED" }) }),
      wakeChat: async () => { calls++; return verdict; },
    });
    waits.create({ sessionKey: "c", repo: "o/r", prNumber: 1, until: "merged", expiresAt: "2026-12-21T12:00:00Z" });
    await waits.sweep(); await waits.sweep();
    verdict = "done";
    await waits.sweep(); await waits.sweep();
    expect(calls).toBe(3);
  });

  test("refuses a bad repo, number, until or deadline", () => {
    const w = setup(snap({}));
    const base = { sessionKey: "c", repo: "o/r", prNumber: 1, until: "merged", expiresAt: "2026-12-21T12:00:00Z" };
    expect(() => w.waits.create({ ...base, repo: "x" })).toThrow();
    expect(() => w.waits.create({ ...base, prNumber: 0 })).toThrow();
    expect(() => w.waits.create({ ...base, until: "soon" })).toThrow();
    expect(() => w.waits.create({ ...base, expiresAt: "2026-12-21T09:00:00Z" })).toThrow();
  });
});
