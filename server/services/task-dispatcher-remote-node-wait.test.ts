/**
 * A wait declared by the agent on a node (`wait_for_condition`) comes back to this board as a
 * `todo` + `waiting` report. The card must end in `todo` with a deferral and a closed node run,
 * the way a local turn's wait does, instead of sitting `in_progress` with nobody working on it.
 *
 * @covers KANBAN-117
 */
import { describe, expect, it } from "bun:test";
import { TASK, dispatch, harness, poll, report } from "./task-dispatcher-remote-node-test-support";

describe("a node run closed with a declared wait", () => {
  it("puts the card in todo with a future deferral and closes the node run", async () => {
    let answer = report({ status: "in_progress", dispatchState: "working" });
    const h = harness({ readRun: async () => answer });
    h.seed();
    await dispatch(h);
    expect(h.task().status).toBe("in_progress");

    answer = report({ status: "todo", dispatchState: "waiting" });
    await poll(h, 3);

    const row = h.db.query("SELECT status, dispatch_deferred_until AS until, node_run_open AS open FROM tasks WHERE id = ?").get(TASK) as { status: string; until: string | null; open: number };
    expect(row.status).toBe("todo");
    expect(row.until).not.toBeNull();
    expect(new Date(row.until as string).getTime()).toBeGreaterThan(Date.now());
    expect(row.open).toBe(0);
  });
});

describe("a card held by the cloud spending pace", () => {
  it("shows the pace reason as the chip text, not the node-unreachable sentinel", async () => {
    const h = harness({ cloudPaceHold: () => "pace: 3 pt/h over 1 allowed" });
    h.seed();
    await dispatch(h);
    const row = h.db.query("SELECT status, dispatch_error AS err, dispatch_deferred_until AS until FROM tasks WHERE id = ?").get(TASK) as { status: string; err: string | null; until: string | null };
    expect(row.err).toBe("pace: 3 pt/h over 1 allowed");
    expect(row.until).not.toBeNull();
  });
});
