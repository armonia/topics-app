/**
 * A RESTART BETWEEN THE NODE'S DELIVERY AND ITS RECORDING ON THE CARD.
 *
 * The landing closed the run before the branch was written on the row, so a
 * restart in the download concluded whatever the row still held: the round
 * before (card 2604bf7b) or nothing at all (card 8a6718f0).
 *
 * @covers KANBAN-76
 * @covers KANBAN-137
 */
import { describe, it, expect } from "bun:test";
import { report, harness, flush, dispatch, poll, TASK } from "./task-dispatcher-remote-node-test-support";

const OLD_BRANCH = "claude/card-old-v1diuz";
const NEW_BRANCH = "claude/card-new-b452";
const NEW_COMMIT = "06889a77b9aa";

function cutInDownload() {
  let cut = true;
  const h = harness({
    bundle: new Uint8Array([1, 2, 3]),
    bundleGate: () => (cut ? new Promise<void>(() => {}) : Promise.resolve()),
    planted: { planted: true, commit: NEW_COMMIT, commitCount: 1, reason: null },
    readRun: () => Promise.resolve(report({
      status: "review", dispatchState: "delivered", deliveryBranch: NEW_BRANCH, deliveryCommit: NEW_COMMIT, baseSha: "abcdef0123456789",
    })),
  });
  /** Runs the second round up to the download, then restarts the server and lets it recover. */
  const restartBeforeRecording = async (row: string) => {
    h.seed();
    await dispatch(h);
    h.db.run(`UPDATE tasks SET ${row} WHERE id = ?`, [TASK]);
    void h.dispatcher.reconcile({ reason: "poll" });
    await flush(40);
    expect(h.calls).toContain("bundle");
    cut = false;
    const next = h.restart();
    await next.reconcile({ reason: "boot" });
    await flush(40);
    await next.reconcile({ reason: "poll" });
    await flush(40);
  };
  return { h, restartBeforeRecording };
}

describe("restart before the node's delivery is recorded", () => {
  it("an old delivery on the row and no prior_commit: the card gets the NEW branch and commit", async () => {
    const { h, restartBeforeRecording } = cutInDownload();
    await restartBeforeRecording(
      `delivery_branch = '${OLD_BRANCH}', delivery_commit = 'e6ba46c783aa', prior_commit = NULL`,
    );
    expect(h.task().deliveryBranch).toBe(NEW_BRANCH);
    expect(h.task().deliveryCommit).toBe(NEW_COMMIT);
    expect(h.task().status).toBe("review");
    expect(h.calls.filter((c) => c === "create")).toHaveLength(1);
  });

  it("both fields empty (sent back, redelivered): the new branch is recorded before review", async () => {
    const { h, restartBeforeRecording } = cutInDownload();
    await restartBeforeRecording(
      `delivery_branch = NULL, delivery_commit = NULL, prior_branch = '${OLD_BRANCH}', ` +
      "dispatch_state = 'delivered', updated_at = '2020-01-01 00:00:00'",
    );
    expect(h.task().deliveryBranch).toBe(NEW_BRANCH);
    expect(h.task().deliveryCommit).toBe(NEW_COMMIT);
    expect(h.task().status).toBe("review");
  });

  it("a closed run with nothing recorded and earlier branches does not enter review", async () => {
    const h = harness();
    h.seed();
    await dispatch(h);
    h.db.run(
      "UPDATE tasks SET dispatch_state = 'delivered', node_run_open = 0, delivery_branch = NULL, delivery_commit = NULL, " +
      "prior_branch = ?, updated_at = '2020-01-01 00:00:00' WHERE id = ?",
      [OLD_BRANCH, TASK],
    );
    const next = h.restart();
    await next.reconcile({ reason: "boot" });
    await flush(40);
    expect(h.task().status).not.toBe("review");
    expect(h.comments().some((c) => c.content.includes(OLD_BRANCH))).toBe(true);
  });

  it("the visual proof runs with the delivery already recorded and the run closed", async () => {
    const seen: Array<{ branch: string | null; open: boolean }> = [];
    const h = harness({
      bundle: new Uint8Array([1]),
      planted: { planted: true, commit: NEW_COMMIT, commitCount: 1, reason: null },
      readRun: () => Promise.resolve(report({ status: "review", deliveryBranch: NEW_BRANCH, deliveryCommit: NEW_COMMIT, baseSha: "abcdef0123456789" })),
    }, {
      proveDelivery: async () => { seen.push({ branch: h.task().deliveryBranch ?? null, open: h.svc.nodeRunIsOpen(TASK) }); return null; },
    });
    h.seed();
    await dispatch(h);
    await poll(h);
    expect(seen).toEqual([{ branch: NEW_BRANCH, open: false }]);
  });
});
