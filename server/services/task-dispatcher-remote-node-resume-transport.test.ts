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
import { describe, it, expect } from "bun:test";
import { report, harness, flush, dispatch } from "./task-dispatcher-remote-node-test-support";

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
