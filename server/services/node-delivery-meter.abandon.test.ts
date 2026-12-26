/**
 * A card that leaves its delivery gives its meter slot back, through the REAL
 * checks gate: what matters is what becomes of the run and of its checkout.
 *
 * 23/12/2026, card b1e75300: back in todo, it kept one of the three slots while
 * four finished deliveries waited for one.
 *
 * @covers KANBAN-LAND-NODE-QUEUE-02
 */
import { describe, expect, test } from "bun:test";
import { createChecksGate, type ChecksLane, type ChecksVerdict } from "./checks-gate";
import { createNodeDeliveryMeter } from "./node-delivery-meter";

const GREEN: ChecksVerdict = { ok: true, comment: "green" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2_000; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error(`never happened: ${what}`);
}

/** One meter slot and one lane, so whoever keeps either is visible at once. */
function board(run: (taskId: string, lane: ChecksLane) => Promise<ChecksVerdict | null>) {
  const status = new Map([["a", "in_progress"], ["b", "in_progress"]]);
  const events: string[] = [];
  const legs = new Map<string, number>();
  const gate = createChecksGate({ maxConcurrent: 1 });
  const meter = createNodeDeliveryMeter({
    readTask: (id) => ({ status: status.get(id)!, projectId: "p", deliveryBranch: `topics/${id}`, deliveryCommit: `${id}-c1` }),
    declaredChecks: () => [{ name: "gates:fast", cmd: "bun run gates:fast" }],
    checkout: async (id) => {
      events.push(`checkout ${id}`);
      return { cwd: `/tmp/wt-${id}`, head: async () => `${id}-c1`, release: async () => { events.push(`release ${id}`); } };
    },
    runGate: async (id, _project, legMs) => {
      const out = await gate.leg(id, { commit: `${id}-c1`, legMs, run: (lane) => { events.push(`run ${id}`); return run(id, lane); } });
      legs.set(id, (legs.get(id) ?? 0) + 1);
      return out;
    },
    cancelGate: (id) => gate.cancel(id),
    recapture: async () => undefined,
    tryLand: async () => undefined,
    redComment: async (id) => `verdict of ${id}`,
    legMs: 2,
    maxLegs: 100_000,
    maxParallel: 1,
    existsSync: () => true,
  });
  return { status, events, legs, gate, meter };
}

describe("a card that leaves its delivery", () => {
  test("with its run still queued for a lane: the run never starts, and the next delivery takes the slot", async () => {
    const { status, events, legs, gate, meter } = board(async () => GREEN);
    // Somebody else's checks hold the only lane.
    const lane = deferred<ChecksVerdict>();
    void gate.leg("local", { commit: "x", legMs: 1, run: () => lane.promise });

    const a = meter.measureBeforeReview("a");
    const b = meter.measureBeforeReview("b");
    await until(() => (legs.get("a") ?? 0) > 0, "a is waiting for the lane");
    expect(meter.isQueued("b")).toBe(true);

    status.set("a", "todo");
    expect(await a).toBeUndefined();
    await until(() => meter.isMeasuring("b"), "b got the slot");
    expect(gate.isRunning("a")).toBe(false);

    lane.resolve(GREEN);
    expect(await b).toBe("verdict of b");
    expect(events).toEqual(["checkout a", "release a", "checkout b", "run b", "release b"]);
  });

  test("with its run going: the checkout is released only after the run is over", async () => {
    const dying = deferred<void>();
    let aborted = false;
    const { status, events, meter } = board(async (_id, lane) => {
      await new Promise<void>((stop) => lane.signal.addEventListener("abort", () => stop(), { once: true }));
      aborted = true;
      await dying.promise; // its processes take a moment to exit
      events.push("run over");
      throw new Error("killed");
    });
    const a = meter.measureBeforeReview("a");
    await until(() => events.includes("run a"), "the run started");
    status.set("a", "todo");
    await until(() => aborted, "the run was told to stop");
    expect(events).not.toContain("release a");
    dying.resolve();
    expect(await a).toBeUndefined();
    expect(events).toEqual(["checkout a", "run a", "run over", "release a"]);
  });

  test("and comes back within a leg on the same commit: the measure it had goes on to its verdict", async () => {
    const round = deferred<ChecksVerdict>();
    const { status, events, legs, meter } = board(() => round.promise);
    const a = meter.measureBeforeReview("a");
    await until(() => (legs.get("a") ?? 0) > 0, "a is being measured");
    // Away for exactly one reading of the card, whatever the clock does.
    const read = status.get.bind(status);
    let away = 1;
    status.get = (id) => (id === "a" && away-- > 0 ? "todo" : read(id));
    const seen = legs.get("a")!;
    await until(() => legs.get("a")! > seen + 5, "a is still being measured");
    round.resolve(GREEN);
    expect(await a).toBe("verdict of a");
    expect(events).toEqual(["checkout a", "run a", "release a"]);
  });

  test("while it queues for the slot: it opens no checkout", async () => {
    const round = deferred<ChecksVerdict>();
    const { status, events, meter } = board(() => round.promise);
    const a = meter.measureBeforeReview("a");
    const b = meter.measureBeforeReview("b");
    await until(() => events.includes("run a"), "a is being measured");
    status.set("b", "todo");
    round.resolve(GREEN);
    await a;
    expect(await b).toBeUndefined();
    expect(events).not.toContain("checkout b");
  });
});
