/**
 * "I'll take it" on a card running on another machine: the run is cancelled there and nothing it
 * produces is applied to the card.
 *
 * @covers KANBAN-RECON-04
 */
import { describe, expect, it } from "bun:test";
import { takeCard } from "./step-owners";
import { TASK, dispatch, flush, harness, poll, report } from "./task-dispatcher-remote-node-test-support";

const delivery = () => report({ status: "review", dispatchState: null, deliveryBranch: "topics/late", deliveryCommit: "abc1234" });
const take = (h: ReturnType<typeof harness>) => takeCard(h.db, TASK, { actor: "user" });
const untouched = (h: ReturnType<typeof harness>) => {
  const task = h.task();
  expect(task.status).toBe("in_progress");
  expect(task.deliveryCommit ?? null).toBeNull();
  expect(h.created).toHaveLength(1);
};

describe("a card a person took while it runs on a node", () => {
  it("the take cancels the run on the node", async () => {
    const h = harness();
    h.seed();
    await dispatch(h);
    take(h);
    expect(await h.dispatcher.cancelRemoteRun!(TASK)).toBe(true);
    expect(h.calls).toContain("cancel:run-1");
    expect(h.task().dispatchState ?? null).toBeNull();
    await poll(h, 3);
    untouched(h);
  });

  it("a delivery that is already waiting on the node is not applied", async () => {
    let answer = report();
    const h = harness({ readRun: async () => answer });
    h.seed();
    await dispatch(h);
    take(h);
    answer = delivery();
    await poll(h, 3);
    expect(h.calls).toContain("cancel:run-1");
    expect(h.plantedWith).toEqual([]);
    untouched(h);
  });

  it("taken while the branch was coming over: no delivery is recorded", async () => {
    let answer = report();
    const h: ReturnType<typeof harness> = harness({ readRun: async () => answer, onBundle: () => take(h) });
    h.seed();
    await dispatch(h);
    await poll(h);
    answer = delivery();
    await poll(h, 3);
    expect(h.calls).toContain("cancel:run-1");
    untouched(h);
  });

  it("a cancel the node does not confirm is asked again", async () => {
    let down = true;
    const h = harness({ cancelRun: async () => { if (down) throw new Error("node unreachable"); }, readRun: async () => delivery() });
    h.seed();
    await dispatch(h);
    take(h);
    expect(await h.dispatcher.cancelRemoteRun!(TASK)).toBe(false);
    down = false;
    await poll(h);
    expect(h.calls.filter((c) => c === "cancel:run-1")).toHaveLength(2);
    untouched(h);
  });

  it("after a restart the open run is cancelled and the card is not requeued", async () => {
    const h = harness();
    h.seed();
    await dispatch(h);
    take(h);
    const second = h.restart();
    await second.reconcile({ reason: "boot" });
    await flush();
    expect(h.calls).toContain("cancel:run-1");
    untouched(h);
  });
});
