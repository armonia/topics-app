/**
 * A wait declared by the agent on a node (`wait_for_condition`) comes back to this board as a
 * `todo` + `waiting` report. The card must end in `todo` with a deferral and a closed node run,
 * the way a local turn's wait does, instead of sitting `in_progress` with nobody working on it.
 *
 * @covers KANBAN-117, MACHINE-50, KANBAN-CLOUD-WAIT-01
 */
import { afterEach, describe, expect, it } from "bun:test";
import { MACHINE, TASK, dispatch, harness, poll, report } from "./task-dispatcher-remote-node-test-support";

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

describe("a cloud run closed with a declared wait", () => {
  it("keeps the pushed branch on the card and waits the minutes asked, with the session's reason", async () => {
    let answer = report({ status: "in_progress", dispatchState: "working" });
    const h = harness({ baseUrl: "claude-cloud://", readRun: async () => answer });
    h.seed();
    await dispatch(h);
    const before = Date.now();

    answer = report({ status: "todo", dispatchState: "waiting", reason: "the other delivery is not on main yet", waitMinutes: 40, deliveryBranch: "claude/card-x" });
    await poll(h, 3);

    const row = h.db.query("SELECT status, delivery_branch AS branch, delivery_commit AS tip, dispatch_error AS why, dispatch_deferred_until AS until, node_run_open AS open FROM tasks WHERE id = ?").get(TASK) as { status: string; branch: string | null; tip: string | null; why: string; until: string; open: number };
    expect(row).toMatchObject({ status: "todo", branch: "claude/card-x", tip: null, open: 0 });
    expect(row.why).toContain("the other delivery is not on main yet");
    expect(Math.round((Date.parse(row.until) - before) / 60_000)).toBe(40);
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

describe("a card pinned on the cloud and held by the pace for too long", () => {
  const prior = process.env.TOPICS_CLOUD_PACE_RELEASE_MINUTES;
  afterEach(() => { if (prior === undefined) delete process.env.TOPICS_CLOUD_PACE_RELEASE_MINUTES; else process.env.TOPICS_CLOUD_PACE_RELEASE_MINUTES = prior; });

  it("loses the machine with a note, with no timed exclusion, once the wait passes the limit", async () => {
    process.env.TOPICS_CLOUD_PACE_RELEASE_MINUTES = "0";
    const h = harness({ cloudPaceHold: () => "pace: 3 pt/h over 1 allowed" });
    h.seed();
    h.db.run("UPDATE tasks SET overflowed_at = ? WHERE id = ?", [new Date().toISOString(), TASK]);
    await dispatch(h);
    const t = h.task();
    expect(t).toMatchObject({ status: "todo", machineId: null });
    expect(t.overflowedAt).toBeUndefined();
    // The pick leaves a paced cloud out by itself: a timed skip would outlive the reason.
    expect(t.overflowSkipMachines ?? []).not.toContain(MACHINE);
    const notes = h.db.query("SELECT content FROM task_comments WHERE task_id = ?").all(TASK) as { content: string }[];
    expect(notes.some((n) => n.content.includes("Tolta dal cloud sopra il ritmo"))).toBe(true);
  });

  it("keeps the card on the machine before the limit", async () => {
    delete process.env.TOPICS_CLOUD_PACE_RELEASE_MINUTES;
    const h = harness({ cloudPaceHold: () => "pace: 3 pt/h over 1 allowed" });
    h.seed();
    await dispatch(h);
    expect(h.task().machineId).toBe(MACHINE);
  });
});

describe("a cloud launch that finds no account after the brake let the card through", () => {
  it("waits with the real reason and keeps the machine chosen by hand", async () => {
    const h = harness({ createRun: async () => { throw Object.assign(new Error("x: spent; y: over pace"), { reason: "cloud_wait" }); } });
    h.seed();
    await dispatch(h);
    expect(h.task()).toMatchObject({ status: "todo", machineId: MACHINE });
    const row = h.db.query("SELECT dispatch_error AS err FROM tasks WHERE id = ?").get(TASK) as { err: string | null };
    expect(row.err).toBe("x: spent; y: over pace");
  });

  it("sends a card the system moved there back to the queue at once", async () => {
    const h = harness({ createRun: async () => { throw Object.assign(new Error("x: spent; y: over pace"), { reason: "cloud_wait" }); } });
    h.seed();
    h.db.run("UPDATE tasks SET overflowed_at = ? WHERE id = ?", [new Date().toISOString(), TASK]);
    await dispatch(h);
    const t = h.task();
    expect(t).toMatchObject({ status: "todo", machineId: null });
    expect(t.overflowSkipMachines).toContain(MACHINE);
  });
});
