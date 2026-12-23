import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "fs";
import { join } from "path";
import { createPrWaits, ghPrReader, type PrSnapshot, type PrWakeTarget } from "./service";

// @covers PRWAIT-01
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

type Ctx = Record<string, unknown>;
const run = (name: string, conclusion: string | null, isRequired = false, extra: Ctx = {}): Ctx =>
  ({ __typename: "CheckRun", name, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion, isRequired, ...extra });

/** A wait fed by the production reader, so what is tested goes from GitHub's answer to the wake text. */
function setupGh(until: "merged" | "checks_done", rollup: string, pages: Ctx[][], prState = "OPEN") {
  const db = new Database(":memory:");
  db.exec(sql);
  const wakes: PrWakeTarget[] = [];
  let calls = 0;
  const answer = (page: number) => ({ data: { repository: { pullRequest: { state: prState, commits: { nodes: [{ commit: { statusCheckRollup: {
    state: rollup, contexts: { pageInfo: { hasNextPage: page < pages.length - 1, endCursor: `c${page}` }, nodes: pages[page] },
  } } }] } } } } });
  const read = ghPrReader(async (argv) => {
    calls++;
    const after = argv.find((a) => a.startsWith("after="));
    return { code: 0, out: JSON.stringify(answer(after ? Number(after.slice("after=c".length)) + 1 : 0)), err: "" };
  });
  const waits = createPrWaits({ db, read, chatOpen: () => true, now: () => new Date("2026-12-21T10:00:00Z"), wakeChat: async (t) => { wakes.push(t); return "done"; } });
  waits.create({ sessionKey: "c", repo: "o/r", prNumber: 7, until, expiresAt: "2026-12-21T12:00:00Z" });
  return { waits, text: () => wakes[0]?.wakeText ?? null, calls: () => calls };
}

describe("pr waits: the checks of the head commit", () => {
  test("a green required check and a cancelled optional one is not a FAILURE, and the cancelled one is named", async () => {
    const w = setupGh("checks_done", "FAILURE", [[run("verdict", "SUCCESS", true), run("smoke (macos-latest)", "CANCELLED")]]);
    await w.waits.sweep();
    expect(w.text()).toContain("checks done (SUCCESS)");
    expect(w.text()).toContain("cancelled, not required: smoke (macos-latest)");
    expect(w.text()).not.toContain("FAILURE");
  });

  test("a failed required check is a FAILURE and is named", async () => {
    const w = setupGh("checks_done", "FAILURE", [[run("verdict", "FAILURE", true), run("smoke (macos-latest)", "CANCELLED")]]);
    await w.waits.sweep();
    expect(w.text()).toContain("checks done (FAILURE)");
    expect(w.text()).toContain("failed, required: verdict; cancelled, not required: smoke (macos-latest)");
  });

  test("a merged pull request reports the same verdict", async () => {
    const w = setupGh("merged", "FAILURE", [[run("verdict", "SUCCESS", true), run("smoke (macos-latest)", "CANCELLED")]], "MERGED");
    await w.waits.sweep();
    expect(w.text()).toContain("checks SUCCESS; cancelled, not required: smoke (macos-latest)");
    expect(w.text()).not.toContain("FAILURE");
  });

  test("a red check with another one still running keeps the wait open", async () => {
    for (const unfinished of [run("unit", null), run("unit", null, true, { status: "QUEUED" }), { __typename: "StatusContext", context: "legacy", state: "PENDING" }]) {
      const w = setupGh("checks_done", "FAILURE", [[run("pr overlap", "FAILURE"), unfinished]]);
      await w.waits.sweep();
      expect(w.text()).toBeNull();
    }
  });

  test("a required status that has not reported keeps the wait open", async () => {
    const w = setupGh("checks_done", "EXPECTED", [[run("unit", "SUCCESS")]]);
    await w.waits.sweep();
    expect(w.text()).toBeNull();
  });

  test("with no required check, every check counts", async () => {
    const w = setupGh("checks_done", "FAILURE", [[run("unit", "FAILURE"), run("lint", "SUCCESS")]]);
    await w.waits.sweep();
    expect(w.text()).toContain("checks done (FAILURE)");
    expect(w.text()).toContain("failed, not required: unit");
  });

  test("only the latest run of a check counts", async () => {
    const ci = (databaseId: number) => ({ databaseId, checkSuite: { workflowRun: { event: "pull_request", workflow: { name: "CI" } } } });
    const w = setupGh("checks_done", "FAILURE", [[run("verdict", "CANCELLED", true, ci(1)), run("verdict", "SUCCESS", true, ci(2))]]);
    await w.waits.sweep();
    expect(w.text()).toContain("checks done (SUCCESS)");
  });

  test("reads every page of checks", async () => {
    const w = setupGh("checks_done", "FAILURE", [[run("pr overlap", "FAILURE")], [run("unit", null)]]);
    await w.waits.sweep();
    expect(w.calls()).toBe(2);
    expect(w.text()).toBeNull();
  });
});
