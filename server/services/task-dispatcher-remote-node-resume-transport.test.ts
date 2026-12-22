/**
 * THE BOOT RESUMES THE TRANSPORT OF A NODE DELIVERY, NOT ONLY ITS MEASURE.
 *
 * 18/12: at every restart the node deliveries that were being measured stopped. The log said
 * the measure was resumed and then nothing more: no branch on origin, no pull request, no
 * checks (12 cards at the 06:53Z restart, 51164a4d stuck at 1/5 over two restarts). The push
 * was queued behind the measure, and the measure is both what a restart cuts and what waits
 * on origin (a CI row reads the pushed commit).
 *
 * The fake origin below is that dependency: the measure completes only once the branch is on
 * it. A resume that measures before it publishes waits forever.
 *
 * Its own file on the lane's shared bench (`task-dispatcher-remote-node-test-support.ts`).
 *
 * @covers KANBAN-137
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { report, harness, flush, dispatch } from "./task-dispatcher-remote-node-test-support";
import { createNodeDeliveryMeter } from "./node-delivery-meter";

const BRANCH = "topics/sapphire-peony";

/** Origin as the measure and the publish see it: a branch set, the pull requests opened, and who waits for a push. */
function fakeOrigin() {
  const branches = new Set<string>();
  const pullRequests = new Set<string>();
  const waiting: Array<() => void> = [];
  return {
    branches, pullRequests,
    push(branch: string) {
      branches.add(branch);
      pullRequests.add(branch); // one PR per branch: a second publish finds it open
      for (const w of waiting.splice(0)) w();
    },
    whenPushed(): Promise<void> {
      return branches.has(BRANCH) ? Promise.resolve() : new Promise<void>((resolve) => { waiting.push(resolve); });
    },
  };
}

describe("ripristino al boot: una consegna di nodo a metà misura riprende il trasporto", () => {
  function setup() {
    const origin = fakeOrigin();
    // Per process: what the publish and the measure do. `cut` = the restart arrives in it (never settles).
    const mode = { publish: "ok" as "ok" | "cut", measure: "ok" as "ok" | "cut" };
    let measured = 0;
    const phase = { current: "running" as "running" | "review" };
    const h = harness({
      bundle: new Uint8Array([1, 2, 3]),
      planted: { planted: true, commit: "c0ffeec0ffee", commitCount: 1, reason: null },
      readRun: () => Promise.resolve(phase.current === "review"
        ? report({ status: "review", deliveryBranch: BRANCH, deliveryCommit: "deadbeefdeadbeef", baseSha: "abcdef0123456789" })
        : report({ status: "in_progress" })),
    }, {
      measureDelivery: async () => {},
      publishBeforeReview: async () => {
        if (mode.publish === "cut") return new Promise<string | null>(() => {});
        origin.push(BRANCH);
        return null;
      },
      measureBeforeReview: async () => {
        if (mode.measure === "cut") return new Promise<string | null>(() => {});
        await origin.whenPushed(); // the CI rows of the bar answer only on a pushed commit
        measured += 1;
        return null;
      },
    });
    return { h, origin, mode, phase, measured: () => measured };
  }

  /** A delivery landed here and cut in its measure by a restart: branch planted, never pushed, card in progress. */
  async function landedAndCut(s: ReturnType<typeof setup>) {
    s.h.seed();
    await dispatch(s.h);
    s.mode.measure = "cut";
    s.phase.current = "review";
    await s.h.dispatcher.reconcile({ reason: "poll" });
    await flush();
    expect(s.h.task().status).toBe("in_progress");
    expect(s.origin.branches.has(BRANCH)).toBe(false);
  }

  function expectDeliveredWithoutNewRun(s: ReturnType<typeof setup>) {
    expect(s.origin.branches.has(BRANCH)).toBe(true);
    expect([...s.origin.pullRequests]).toEqual([BRANCH]);
    expect(s.measured()).toBe(1);
    expect(s.h.task().status).toBe("review");
    expect(s.h.calls.filter((c) => c === "create")).toHaveLength(1); // no new agent run
    expect(s.h.calls.some((c) => c.startsWith("cancel"))).toBe(false);
    expect(s.h.turns).toHaveLength(0);
  }

  it("dopo il boot: ramo su origin, PR aperta, misura completata, nessuna corsa nuova", async () => {
    const s = setup();
    await landedAndCut(s);

    s.mode.measure = "ok";
    const afterRestart = s.h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await flush(60);

    expectDeliveredWithoutNewRun(s);
  });

  it("un secondo riavvio durante la ripresa (nel push) non la lascia ferma", async () => {
    const s = setup();
    await landedAndCut(s);

    // First boot: the resume starts and the restart cuts it in the push.
    s.mode.measure = "ok";
    s.mode.publish = "cut";
    const firstBoot = s.h.restart();
    await firstBoot.reconcile({ reason: "boot" });
    await flush(60);
    expect(s.h.task().status).toBe("in_progress");

    s.mode.publish = "ok";
    const secondBoot = s.h.restart();
    await secondBoot.reconcile({ reason: "boot" });
    await flush(60);

    expectDeliveredWithoutNewRun(s);
  });

  it("un secondo riavvio durante la ripresa (nella misura) non la lascia ferma e non apre una seconda PR", async () => {
    const s = setup();
    await landedAndCut(s);

    // First boot: the push goes through, the restart cuts the measure again.
    const firstBoot = s.h.restart();
    await firstBoot.reconcile({ reason: "boot" });
    await flush(60);
    expect(s.origin.branches.has(BRANCH)).toBe(true);
    expect(s.h.task().status).toBe("in_progress");

    s.mode.measure = "ok";
    const secondBoot = s.h.restart();
    await secondBoot.reconcile({ reason: "boot" });
    await flush(60);

    expectDeliveredWithoutNewRun(s);
  });
});

/**
 * A virtual clock for the timers armed with exactly `ceilingMs`; every other timer stays real. They fire only
 * when the test advances the clock, and each one counts from the moment the product armed it.
 */
function manualCeilingClock(ceilingMs: number) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const pending = new Map<object, { due: number; fire: () => void }>();
  let now = 0;
  let armed = 0;
  globalThis.setTimeout = ((fire: () => void, ms?: number, ...args: unknown[]) => {
    if (ms !== ceilingMs) return realSetTimeout(fire, ms, ...args);
    const handle = {};
    pending.set(handle, { due: now + ms, fire });
    armed += 1;
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
    if (!pending.delete(handle as unknown as object)) realClearTimeout(handle);
  }) as typeof clearTimeout;
  return {
    /** How many ceilings the product has armed so far: zero would make the whole case vacuous. */
    armed: () => armed,
    advance(ms: number) {
      now += ms;
      for (const [handle, timer] of [...pending]) {
        if (timer.due <= now && pending.delete(handle)) timer.fire();
      }
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

/** Lets every queued continuation run, without waiting on the wall clock. */
async function settle() {
  for (let i = 0; i < 20; i++) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    await flush(60);
  }
}

/**
 * The cause found on 18/12: the boot resumed 20+ landings at once, the meter measures three at a time
 * (`maxParallel`), and the 90 minute ceiling started before the slot. The ones queued behind the first
 * three spent their ceiling waiting and went to review unmeasured. Here: four landings resumed at one
 * boot, the real meter at three slots, a ceiling the test expires by hand. The fourth waits longer than the
 * ceiling for its slot, and must still be measured before it enters review. No wall clock: on a loaded runner
 * a short real ceiling expired during the measure itself (merge group run, load 79 on 16 cores).
 */
describe("ripristino al boot: quattro consegne riprese insieme, meter a tre slot", () => {
  const CARDS = ["card-a", "card-b", "card-c", "card-d"];
  // An odd value, so that the manual clock catches this ceiling and nothing else.
  const CEILING_MS = 90 * 60_000 + 1;
  let clock: ReturnType<typeof manualCeilingClock>;
  beforeEach(() => { clock = manualCeilingClock(CEILING_MS); });
  afterEach(() => { clock.restore(); });

  function setup() {
    const onOrigin = new Set<string>();
    const pullRequests: string[] = [];
    const measured: string[] = [];
    const ceilingLogs: string[] = [];
    // One CI per card: the test decides when each answers.
    const ci = new Map<string, () => void>();
    const mode = { measure: "cut" as "cut" | "meter" };
    let meter: ReturnType<typeof createNodeDeliveryMeter> | null = null;
    const branchOfRun = (runId: string) => `topics/resumed-${runId}`;
    const h = harness({
      bundle: new Uint8Array([1, 2, 3]),
      planted: { planted: true, commit: "c0ffeec0ffee", commitCount: 1, reason: null },
      readRun: (runId) => Promise.resolve(report({ status: "review", deliveryBranch: branchOfRun(runId), deliveryCommit: "deadbeefdeadbeef", baseSha: "abcdef0123456789" })),
    }, {
      measureDelivery: async () => {},
      measureBeforeReviewCeilingMs: CEILING_MS,
      log: (msg) => { if (msg.includes("oltre il tetto")) ceilingLogs.push(msg); },
      publishBeforeReview: async (taskId) => {
        const branch = h.svc.get(taskId)!.task.deliveryBranch!;
        if (!onOrigin.has(branch)) pullRequests.push(branch);
        onOrigin.add(branch);
        return null;
      },
      measureBeforeReview: (taskId, opts) => mode.measure === "cut"
        ? new Promise<string | null>(() => {})
        : meter!.measureBeforeReview(taskId, opts),
    });
    meter = createNodeDeliveryMeter({
      readTask: (id) => h.svc.get(id)?.task,
      declaredChecks: () => [{ name: "ci", cmd: "ci" }],
      checkout: async () => ({ cwd: "/tmp", head: async () => "deadbeefdeadbeef", release: async () => {} }),
      runGate: async (taskId) => {
        // The CI row reads the pushed commit: a branch only here would never answer.
        if (!onOrigin.has(h.svc.get(taskId)!.task.deliveryBranch!)) return { pending: true };
        await new Promise<void>((resolve) => { ci.set(taskId, resolve); });
        measured.push(taskId);
        return null;
      },
      recapture: async () => {},
      tryLand: async () => {},
      redComment: async () => null,
      maxParallel: 3,
      maxLegs: 3,
    });
    return { h, onOrigin, pullRequests, measured, ceilingLogs, ci, mode };
  }

  it("la quarta, in coda per lo slot oltre il tetto, viene misurata e va in review con ramo e PR, senza corse nuove", async () => {
    const s = setup();
    for (const id of CARDS) s.h.seed(id);
    // The node runs a few at a time: launch and land in rounds until all four delivered. Every measure hangs,
    // and the restart below cuts them all.
    for (let round = 0; round < CARDS.length && s.h.calls.filter((c) => c === "create").length < CARDS.length; round++) {
      await dispatch(s.h);
      await s.h.dispatcher.reconcile({ reason: "poll" });
      await flush(60);
    }
    expect(s.h.calls.filter((c) => c === "create")).toHaveLength(CARDS.length);
    for (const id of CARDS) expect(s.h.svc.get(id)!.task.status).toBe("in_progress");
    expect(s.onOrigin.size).toBe(0);

    s.mode.measure = "meter";
    const afterRestart = s.h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await settle();

    // Every branch is on origin with its pull request; three measures hold the slots, one waits.
    expect(s.onOrigin.size).toBe(CARDS.length);
    expect(s.pullRequests).toHaveLength(CARDS.length);
    expect(s.ci.size).toBe(3);
    const queued = CARDS.find((id) => !s.ci.has(id))!;
    expect(clock.armed()).toBe(3); // the queued one has no ceiling running yet

    // The queue lasts past the ceiling: the first three finish just before theirs.
    clock.advance(CEILING_MS * 0.7);
    for (const id of [...s.ci.keys()]) s.ci.get(id)!();
    await settle();
    clock.advance(CEILING_MS * 0.7);
    await settle();
    // Waited for its slot longer than the ceiling, measured since a short while: still being measured.
    expect(s.ci.has(queued)).toBe(true);
    expect(s.h.svc.get(queued)!.task.status).toBe("in_progress");
    expect(clock.armed()).toBe(CARDS.length);
    s.ci.get(queued)!();
    await settle();

    expect([...s.measured].sort()).toEqual([...CARDS].sort());
    expect(s.ceilingLogs).toEqual([]);
    for (const id of CARDS) expect(s.h.svc.get(id)!.task.status).toBe("review");
    expect(s.pullRequests).toHaveLength(CARDS.length); // one PR per branch, none opened twice
    expect(s.h.calls.filter((c) => c === "create")).toHaveLength(CARDS.length); // no new agent run
    expect(s.h.calls.some((c) => c.startsWith("cancel"))).toBe(false);
    expect(s.h.turns).toHaveLength(0);
  });
});
