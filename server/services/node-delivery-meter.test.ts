/**
 * The bar of a delivery planted from another machine (`node-delivery-meter.ts`):
 * measured on a throwaway checkout, CI rows and local commands alike, and
 * followed by the offer to the automatic land.
 *
 * @covers LAND-05
 */
import { describe, expect, test } from "bun:test";
import { E2E_CI_CHECK } from "../../shared/board";
import { createNodeDeliveryMeter, type NodeDeliveryCheckout } from "./node-delivery-meter";
import type { AutoLandCard } from "../../shared/land-stops";
import { createAutoLander } from "./auto-land";
import type { ChecksLeg } from "./checks-gate";

const TASK = "card-pc";
const inReview = { status: "review", projectId: "p", deliveryBranch: "topics/x", deliveryCommit: "abc1234" };

function meter(over: {
  checks?: Array<{ name: string; cmd: string }>; legs?: ChecksLeg[]; lease?: boolean; task?: typeof inReview | undefined;
  existsSync?: (path: string) => boolean; leaseAfterFirst?: boolean; noCheckoutDep?: boolean;
} = {}) {
  const events: string[] = [];
  const notes: string[] = [];
  const legs = [...(over.legs ?? [{ ok: true, comment: "ok" } as unknown as ChecksLeg])];
  let checkoutCount = 0;
  const m = createNodeDeliveryMeter({
    readTask: () => (over.task === undefined && "task" in over ? undefined : (over.task ?? inReview)),
    declaredChecks: () => over.checks ?? [{ name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd }],
    checkout: over.noCheckoutDep ? undefined : async () => {
      if (over.lease === false) return null;
      checkoutCount += 1;
      if (checkoutCount > 1 && over.leaseAfterFirst === false) return null;
      events.push("checkout");
      return { cwd: `/tmp/wt-${checkoutCount}`, head: async () => "abc1234", release: async () => { events.push("release"); } };
    },
    runGate: async (_id, _p, _leg, at) => {
      const ref = await at();
      events.push(`gate@${ref?.commit}`);
      return legs.shift() ?? null;
    },
    recapture: async () => { events.push("recapture"); },
    tryLand: async () => { events.push("land"); },
    note: (_id, text) => { notes.push(text); },
    legMs: 1,
    existsSync: over.existsSync ?? (() => true),
  });
  return { m, events, notes };
}

describe("node delivery meter", () => {
  test("a CI-only bar is measured on the throwaway checkout, then the card is offered to the land", async () => {
    const { m, events } = meter();
    await m.measure(TASK);
    expect(events).toEqual(["checkout", "gate@abc1234", "release", "recapture", "land"]);
  });

  test("a leg still pending is asked again until the round settles", async () => {
    const { m, events } = meter({ legs: [{ pending: true }, { pending: true }, { ok: true, comment: "" } as unknown as ChecksLeg] });
    await m.measure(TASK);
    expect(events.filter((e) => e.startsWith("gate"))).toHaveLength(3);
    expect(events.at(-1)).toBe("land");
  });

  test("a bar mixing CI and a local command is measured on the checkout too (card dcdee50e)", async () => {
    const { m, events } = meter({
      checks: [{ name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd }, { name: "typecheck", cmd: "bun run typecheck" }],
    });
    await m.measure(TASK);
    expect(events).toEqual(["checkout", "gate@abc1234", "release", "recapture", "land"]);
  });

  test("a bar made entirely of local commands is measured on the checkout too", async () => {
    const { m, events } = meter({ checks: [{ name: "typecheck", cmd: "bun run typecheck" }] });
    await m.measure(TASK);
    expect(events).toEqual(["checkout", "gate@abc1234", "release", "recapture", "land"]);
  });

  test("no checkout to measure on: nothing runs, nothing lands, and the card says why", async () => {
    const { m, events, notes } = meter({ lease: false });
    await m.measure(TASK);
    expect(events).toEqual([]);
    expect(notes).toEqual(["nessun checkout su cui misurare"]);
  });

  test("no checkout function on this server: the card says why instead of staying mute", async () => {
    const notes: string[] = [];
    const m = createNodeDeliveryMeter({
      readTask: () => inReview,
      declaredChecks: () => [{ name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd }],
      runGate: async () => ({ ok: true, comment: "ok" } as unknown as ChecksLeg),
      recapture: async () => {},
      tryLand: async () => {},
      note: (_id, text) => { notes.push(text); },
    });
    await m.measure(TASK);
    expect(notes).toEqual(["nessun checkout disponibile su questo server per misurare una consegna di nodo"]);
  });

  test("the checkout came back empty: nothing runs, nothing lands, and the card says why", async () => {
    const { m, events, notes } = meter({ lease: false });
    await m.measure(TASK);
    expect(events).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("nessun checkout su cui misurare");
  });

  test("the gate throws: the card says why instead of staying NULL mute", async () => {
    const { notes } = meter({ legs: [] });
    const broken = createNodeDeliveryMeter({
      readTask: () => inReview,
      declaredChecks: () => [{ name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd }],
      checkout: async () => ({ cwd: "/tmp/wt", head: async () => "abc1234", release: async () => undefined }),
      runGate: async () => { throw new Error("boom"); },
      recapture: async () => undefined,
      tryLand: async () => undefined,
      note: (_taskId, text) => notes.push(text),
      existsSync: () => true,
    });
    await broken.measure(TASK);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("misura fallita");
  });

  test("a card that left review, or has no commit of its own, is left alone with no note: it is not stuck", async () => {
    expect((await (async () => { const x = meter({ task: { ...inReview, status: "done" } }); await x.m.measure(TASK); return x.notes; })())).toEqual([]);
    expect((await (async () => { const x = meter({ task: { ...inReview, deliveryCommit: null as unknown as string } }); await x.m.measure(TASK); return x.notes; })())).toEqual([]);
  });

  /**
   * The checkout's cwd can be gone before a leg ever runs: a process before
   * tore it down after this measure took its lease (card 88bcec11). Launching
   * a check on it would only write a `spawnError`, not measure anything: the
   * meter redoes the checkout on the same delivered commit instead.
   */
  test("a checkout gone before the first leg is redone on the same commit, with no leg on the void", async () => {
    // "/tmp/wt-1" (the first checkout) never exists; the retry's own path does.
    const { m, events } = meter({ existsSync: (p) => p !== "/tmp/wt-1" });
    await m.measure(TASK);
    expect(events).toEqual(["checkout", "checkout", "gate@abc1234", "release", "recapture", "land"]);
  });

  test("a checkout gone and the retry finds none either: no leg, no land", async () => {
    const { m, events } = meter({ existsSync: () => false, leaseAfterFirst: false });
    await m.measure(TASK);
    // The first lease is released once the retry comes back empty; no leg ever runs.
    expect(events).toEqual(["checkout", "release"]);
    expect(events.some((e) => e.startsWith("gate"))).toBe(false);
  });

  /**
   * card a9093b8e (28/11): a node delivery approved for landing, realigned on
   * main while it was being measured. The realign moves the REAL branch in a
   * worktree of its own (`taskAutoMerge.realign`); this checkout is detached,
   * opened on whatever `deliveryCommit` was before that merge. Without
   * `reattach`, the gate keeps measuring the stale commit and `checksCommit`
   * never matches `deliveryCommit` again, so the card never lands on its own.
   */
  test("a realign mid-measure moves this SAME checkout, not a fresh one: the gate measures the merge, then the card is offered to land", async () => {
    const events: string[] = [];
    let onDisk = "pre-realign-sha";
    let reattachCalls = 0;
    const checkout: NodeDeliveryCheckout = {
      cwd: "/tmp/wt",
      head: async () => onDisk,
      reattach: async (commit) => { reattachCalls += 1; onDisk = commit; return true; },
      release: async () => { events.push("release"); },
    };
    const m = createNodeDeliveryMeter({
      readTask: () => inReview,
      declaredChecks: () => [{ name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd }],
      checkout: async () => checkout,
      // Stands in for `runChecksGate`: asks the checkout BEFORE the realign
      // (the stale commit), then again with the commit the realign just
      // produced — exactly what `tasks-checks-delivery.ts` does once
      // `taskAutoMerge.realign` answers with a new `commit`.
      runGate: async (_id, _p, _leg, at) => {
        const before = await at();
        events.push(`before@${before?.commit}`);
        const after = await at("post-realign-sha");
        events.push(`measured@${after?.commit}`);
        return { ok: true, comment: "" } as unknown as ChecksLeg;
      },
      recapture: async () => { events.push("recapture"); },
      tryLand: async () => { events.push("land"); },
      existsSync: () => true,
    });
    await m.measure(TASK);
    expect(reattachCalls).toBe(1);
    expect(events).toEqual(["before@pre-realign-sha", "measured@post-realign-sha", "release", "recapture", "land"]);
  });

  /**
   * card a9093b8e, point 4: the verification the card itself asks for, run
   * against the REAL `createAutoLander` (the real `autoLandVerdict`), not a
   * `tryLand` stub that records "land" unconditionally. `recapture` plays the
   * part of `capturaConsegna`, writing the measured commit back onto the row;
   * without that write `checksCommit` stays on the pre-realign sha and the
   * real verdict refuses with `STALE_CHECKS_REASON` instead of landing.
   */
  test("a node delivery approved, realigned mid-measure, measured green: lands by itself through the real verdict", async () => {
    const events: string[] = [];
    const card: AutoLandCard & { id: string; projectId: string } = {
      status: "review", labels: [{ label: "invisibile" }],
      checksState: null, checksCommit: null, checks: null,
      deliveryBranch: "topics/x", deliveryCommit: "pre-realign-sha",
      id: TASK, projectId: "p",
    };
    const autoLander = createAutoLander({
      read: () => ({ task: card, comments: [] }),
      board: () => ({ autoMerge: true, declaredChecks: 1 }),
      land: () => { events.push("land"); },
      note: () => {},
      files: async () => [],
      personPaths: () => [],
    });
    let onDisk = "pre-realign-sha";
    const checkout: NodeDeliveryCheckout = {
      cwd: "/tmp/wt",
      head: async () => onDisk,
      reattach: async (commit) => { onDisk = commit; return true; },
      release: async () => { events.push("release"); },
    };
    const m = createNodeDeliveryMeter({
      readTask: () => ({ status: card.status, projectId: card.projectId, deliveryBranch: card.deliveryBranch, deliveryCommit: card.deliveryCommit }),
      declaredChecks: () => [{ name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd }],
      checkout: async () => checkout,
      // The realign a pre-review check runs (`task-automerge.ts`'s `realign`) moves
      // the branch AND the row's `deliveryCommit` before the gate measures again,
      // same as `tasks-checks-delivery.ts` does for real.
      runGate: async (_id, _p, _leg, at) => {
        await at();
        card.deliveryCommit = "post-realign-sha";
        await at("post-realign-sha");
        return { ok: true, comment: "" } as unknown as ChecksLeg;
      },
      // What `capturaConsegna` does: the commit actually measured becomes the
      // card's `checksCommit`, green.
      recapture: async () => {
        card.checksCommit = await checkout.head();
        card.checksState = "pass";
        card.checks = [{ ok: true, cmd: E2E_CI_CHECK.cmd }];
      },
      tryLand: (projectId, taskId) => autoLander.tryLand(projectId, taskId).then(() => undefined),
      existsSync: () => true,
    });
    await m.measure(TASK);
    expect(card.checksCommit).toBe("post-realign-sha");
    expect(card.deliveryCommit).toBe("post-realign-sha");
    expect(events).toEqual(["release", "land"]);
  });
});

describe("node delivery meter parallelism", () => {
  test("measures wait for CI side by side up to the cap, the next one queues", async () => {
    const started: string[] = [];
    const gates = new Map<string, () => void>();
    const m = createNodeDeliveryMeter({
      readTask: () => inReview,
      declaredChecks: () => [{ name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd }],
      checkout: async () => ({ cwd: "/tmp/wt", head: async () => "abc1234", release: async () => undefined }),
      runGate: async (id) => {
        started.push(id);
        await new Promise<void>((resolve) => gates.set(id, resolve));
        return { ok: true, comment: "" } as unknown as ChecksLeg;
      },
      recapture: async () => undefined,
      tryLand: async () => undefined,
      legMs: 1,
      maxParallel: 3,
      existsSync: () => true,
    });
    const all = ["a", "b", "c", "d"].map((id) => m.measure(id));
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toEqual(["a", "b", "c"]);
    gates.get("a")!();
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toEqual(["a", "b", "c", "d"]);
    for (const id of ["b", "c", "d"]) gates.get(id)!();
    await Promise.all(all);
  });
});

describe("node delivery meter, before review", () => {
  function pre(red: string | null) {
    const events: string[] = [];
    const m = createNodeDeliveryMeter({
      readTask: () => ({ ...inReview, status: "in_progress" }),
      declaredChecks: () => [{ name: "gates:fast", cmd: "bun run gates:fast" }],
      checkout: async () => ({ cwd: "/tmp/wt", head: async () => "abc1234", release: async () => { events.push("release"); } }),
      runGate: async () => { events.push("gate"); return { ok: red === null, comment: "" } as unknown as ChecksLeg; },
      recapture: async () => { events.push("recapture"); },
      tryLand: async () => { events.push("land"); },
      redComment: async () => red,
      legMs: 1,
      existsSync: () => true,
    });
    return { m, events };
  }

  test("a red bar is handed back to the agent, and nothing is offered to the land", async () => {
    const { m, events } = pre("gates:fast rosso");
    expect(await m.measureBeforeReview(TASK)).toBe("gates:fast rosso");
    expect(events).not.toContain("land");
  });

  test("a green bar answers null so the card goes on to review", async () => {
    const { m } = pre(null);
    expect(await m.measureBeforeReview(TASK)).toBeNull();
  });
});

/**
 * card 4f51fb05 (19/12, card 0e3bf737): a measure that only waited for a slot counted as "in progress". A second
 * request for the card left mute and the periodic sweep skipped it (`isMeasuring`), so a node delivery stayed with
 * checks_state NULL. Now a queued measure is `queued`, not `measuring`; a second request joins it and says so.
 *
 * @covers KANBAN-LAND-NODE-QUEUE-01
 */
describe("node delivery meter, queued is not running", () => {
  type Card = { status: string; projectId: string; deliveryBranch: string; deliveryCommit: string; checksState: string | null; checksCommit: string | null };
  function board(ids: string[]) {
    const cards = new Map<string, Card>(ids.map((id) => [id, {
      status: "review", projectId: "p", deliveryBranch: `topics/${id}`, deliveryCommit: `${id}-c1`, checksState: null, checksCommit: null,
    }]));
    const gates = new Map<string, () => void>();
    const gateRuns: string[] = [];
    const notes: Array<{ id: string; text: string }> = [];
    const m = createNodeDeliveryMeter({
      readTask: (id) => cards.get(id),
      declaredChecks: () => [{ name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd }],
      // The checkout lands on whatever the card delivered at the time it is opened.
      checkout: async (id) => {
        const commit = cards.get(id)!.deliveryCommit;
        return { cwd: `/tmp/wt-${id}`, head: async () => commit, release: async () => undefined };
      },
      runGate: async (id, _p, _leg, at) => {
        await at();
        gateRuns.push(id);
        await new Promise<void>((resolve) => gates.set(id, resolve));
        return { ok: true, comment: "" } as unknown as ChecksLeg;
      },
      // What `capturaConsegna` does: the measured commit becomes the card's `checksCommit`.
      recapture: async (id) => { const c = cards.get(id)!; c.checksState = "pass"; c.checksCommit = c.deliveryCommit; },
      tryLand: async () => undefined,
      redComment: async (id) => `red of ${id}`,
      note: (id, text) => { notes.push({ id, text }); },
      legMs: 1,
      maxParallel: 3,
      existsSync: () => true,
    });
    return { m, cards, gates, gateRuns, notes };
  }
  const tick = () => new Promise((r) => setTimeout(r, 20));

  test("with 3 measures running a fourth delivery queues: not measuring, measured when a slot frees, checks_state on the delivered commit", async () => {
    const { m, cards, gates, gateRuns } = board(["a", "b", "c", "d"]);
    const all = ["a", "b", "c", "d"].map((id) => m.measure(id));
    await tick();
    expect(gateRuns).toEqual(["a", "b", "c"]);
    for (const id of ["a", "b", "c"]) expect(m.isMeasuring(id)).toBe(true);
    expect(m.isMeasuring("d")).toBe(false);
    expect(m.isQueued("d")).toBe(true);
    // The node delivers again while the card waits: the measure must take the commit delivered now.
    cards.get("d")!.deliveryCommit = "d-c2";
    gates.get("a")!();
    await tick();
    expect(gateRuns).toEqual(["a", "b", "c", "d"]);
    expect(m.isMeasuring("d")).toBe(true);
    expect(m.isQueued("d")).toBe(false);
    for (const id of ["b", "c", "d"]) gates.get(id)!();
    await Promise.all(all);
    expect(cards.get("d")!.checksState).toBe("pass");
    expect(cards.get("d")!.checksCommit).toBe("d-c2");
    expect(m.isMeasuring("d")).toBe(false);
  });

  test("a second request for a queued card joins the first and leaves a note, instead of returning mute", async () => {
    const { m, gates, gateRuns, notes } = board(["a", "b", "c", "d"]);
    const all = ["a", "b", "c", "d"].map((id) => m.measure(id));
    await tick();
    const again = m.measure("d");
    expect(notes.filter((n) => n.id === "d")).toHaveLength(1);
    expect(notes.find((n) => n.id === "d")!.text).toContain("già in coda");
    gates.get("a")!();
    await tick();
    for (const id of ["b", "c", "d"]) gates.get(id)!();
    await Promise.all([...all, again]);
    expect(gateRuns.filter((id) => id === "d")).toHaveLength(1);
  });

  test("a measure before review for a queued card joins it: same answer, and its ceiling starts with the shared slot", async () => {
    const { m, cards, gates, notes } = board(["a", "b", "c", "d"]);
    cards.get("d")!.status = "in_progress";
    const busy = ["a", "b", "c"].map((id) => m.measure(id));
    let slots = 0;
    const first = m.measureBeforeReview("d", { onSlot: () => { slots += 1; } });
    await tick();
    const second = m.measureBeforeReview("d", { onSlot: () => { slots += 1; } });
    expect(notes.some((n) => n.id === "d" && n.text.includes("già in coda"))).toBe(true);
    expect(slots).toBe(0);
    gates.get("a")!();
    await tick();
    expect(slots).toBe(2);
    gates.get("d")!();
    expect(await first).toBe("red of d");
    expect(await second).toBe("red of d");
    for (const id of ["b", "c"]) gates.get(id)!();
    await Promise.all(busy);
  });
});

describe("a delivery waits for a measure of the same card already running", () => {
  test("measureBeforeReview does not answer until the running measure ends", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let first = true;
    const events: string[] = [];
    const m = createNodeDeliveryMeter({
      readTask: () => ({ ...inReview, status: "in_progress" }),
      declaredChecks: () => [{ name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd }],
      checkout: async () => ({ cwd: "/tmp/wt", head: async () => "abc1234", release: async () => undefined }),
      runGate: async () => { if (first) { first = false; await gate; } events.push("gate"); return null; },
      recapture: async () => undefined,
      tryLand: async () => undefined,
      redComment: async () => null,
      note: () => undefined,
      legMs: 1,
      existsSync: () => true,
    });
    const running = m.measureBeforeReview(TASK);
    await new Promise((r) => setTimeout(r, 20));
    let settled = false;
    const second = m.measureBeforeReview(TASK).then((v) => { settled = true; return v; });
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    release();
    await running;
    expect(await second).toBeNull();
    expect(events.length).toBe(2);
  });

  test("a running measure on a hung checkout does not hold the delivery past its wait ceiling", async () => {
    const m = createNodeDeliveryMeter({
      readTask: () => ({ ...inReview, status: "in_progress" }),
      declaredChecks: () => [{ name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd }],
      checkout: async () => ({ cwd: "/tmp/wt", head: async () => "abc1234", release: async () => undefined }),
      runGate: () => new Promise(() => undefined),
      recapture: async () => undefined,
      tryLand: async () => undefined,
      redComment: async () => null,
      note: () => undefined,
      legMs: 1,
      existsSync: () => true,
    });
    void m.measureBeforeReview(TASK);
    await new Promise((r) => setTimeout(r, 20));
    const answer = await Promise.race([
      m.measureBeforeReview(TASK, { waitCeilingMs: 30 }),
      new Promise<string>((r) => setTimeout(() => r("hung"), 500)),
    ]);
    expect(answer).toBeUndefined();
  });
});

/**
 * A node delivery green on GitHub enters review with no check run here: the pictures of its CI run are
 * brought onto the card by the meter, or the card keeps the shot of an earlier commit.
 *
 * @covers KANBAN-NODE-EVIDENCE-01
 */
describe("node delivery meter, CI already green", () => {
  test("the pictures of the delivered commit are on the card before the delivery goes on to review", async () => {
    const events: string[] = [];
    const m = createNodeDeliveryMeter({
      readTask: () => ({ ...inReview, status: "in_progress" }),
      declaredChecks: () => [{ name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd }],
      checkout: async () => { events.push("checkout"); return null; },
      runGate: async () => null,
      recapture: async () => undefined,
      tryLand: async () => undefined,
      redComment: async () => null,
      beforeSlot: {
        ci: async () => ({ state: "green" }),
        wait: { read: () => null, write: () => undefined, clear: () => undefined },
        attachEvidence: async (id, commit) => {
          await new Promise((r) => setTimeout(r, 5));
          events.push(`evidence ${id}@${commit}`);
        },
      },
    });
    expect(await m.measureBeforeReview(TASK)).toBeNull();
    events.push("review");
    expect(events).toEqual([`evidence ${TASK}@${inReview.deliveryCommit}`, "review"]);
  });
});
