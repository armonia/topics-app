/**
 * Unit tests for `createLateCommentGate.requeue`: the part of the gate that
 * cannot be exercised through the full remote-node harness, because its own
 * `reconcile()` dedupes concurrent calls into one in-flight promise (see
 * `task-dispatcher-reconcile.ts`) and a two-round race on the SAME slot never
 * actually overlaps there. Driving the gate directly against a minimal,
 * hand-built host lets the test land the exact race `await cancelRun` opens.
 * @covers KANBAN-130
 */
import { describe, it, expect } from "bun:test";
import { createLateCommentGate } from "./node-late-comment";
import type { NodeSlot, RemoteRunSlot, RemoteNodeHost } from "./task-dispatcher-remote-node";

const TASK = "card-remota";
const BRIEFED_AT = "2026-11-29T10:00:00.000Z";
const LATE_COMMENT_AT = "2026-11-29T10:05:00.000Z";

function makeNode(runId: string): NodeSlot {
  return { machineId: "m1", baseUrl: "https://node.local", token: "tok", runId, fails: 0, seen: new Set(), primed: true, briefedAt: BRIEFED_AT };
}

function makeHost(task: { status: string }, inFlight: Map<string, RemoteRunSlot>) {
  const releaseCalls: unknown[] = [];
  const host: Pick<RemoteNodeHost, "svc" | "log" | "inFlight" | "releaseAndEmit" | "client"> = {
    client: { cancelRun: async () => {} } as unknown as RemoteNodeHost["client"],
    svc: {
      get: () => ({ task, comments: [{ author: "user", kind: "comment", content: "fix it", createdAt: LATE_COMMENT_AT }] }),
      addComment: () => {},
    } as unknown as RemoteNodeHost["svc"],
    log: () => {},
    inFlight,
    releaseAndEmit: ((args: unknown) => { releaseCalls.push(args); task.status = "todo"; return task; }) as unknown as RemoteNodeHost["releaseAndEmit"],
  };
  return { host: host as RemoteNodeHost, releaseCalls };
}

describe("createLateCommentGate.requeue: the runId check after await cancelRun", () => {
  it("cancels and requeues when the slot still points at the run it just cancelled", async () => {
    const node = makeNode("run-1");
    const task = { status: "in_progress" };
    const inFlight = new Map<string, RemoteRunSlot>([[TASK, { runId: 1, sessionKey: "s", node }]]);
    const { host, releaseCalls } = makeHost(task, inFlight);
    const gate = createLateCommentGate(host, { delete: () => {} });

    const result = await gate.requeue(TASK, node);

    expect(result).toBe(true);
    expect(releaseCalls).toHaveLength(1);
    expect(inFlight.has(TASK)).toBe(false);
  });

  it("does nothing when a brand-new run already replaced this one while cancelRun was in the air", async () => {
    const staleNode = makeNode("run-1");
    const task = { status: "in_progress" };
    // By the time `cancelRun` resolves, the slot is already bound to run-2 (a Stop followed
    // by a Start, both landing during the await): the stale round must leave it exactly alone.
    const freshNode = makeNode("run-2");
    const inFlight = new Map<string, RemoteRunSlot>([[TASK, { runId: 2, sessionKey: "s2", node: freshNode }]]);
    const { host, releaseCalls } = makeHost(task, inFlight);
    const gate = createLateCommentGate(host, { delete: () => {} });

    const result = await gate.requeue(TASK, staleNode);

    expect(result).toBe(false);
    expect(releaseCalls).toHaveLength(0);
    expect(task.status).toBe("in_progress");
    expect(inFlight.get(TASK)?.node?.runId).toBe("run-2");
  });

  it("does nothing when the run was cancelled and the slot freed entirely (no run bound at all)", async () => {
    const staleNode = makeNode("run-1");
    const task = { status: "in_progress" };
    const inFlight = new Map<string, RemoteRunSlot>();
    const { host, releaseCalls } = makeHost(task, inFlight);
    const gate = createLateCommentGate(host, { delete: () => {} });

    const result = await gate.requeue(TASK, staleNode);

    expect(result).toBe(false);
    expect(releaseCalls).toHaveLength(0);
  });
});
