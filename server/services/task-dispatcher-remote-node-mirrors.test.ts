/**
 * The sweep that archives the mirrors of closed cards on a node: a verdict from the node (409)
 * refuses one mirror only, a mute node (timeout, network) still skips the rest of that node.
 *
 * @covers KANBAN-76
 */
import { describe, it, expect } from "bun:test";
import { NodeError } from "./node-client";
import { MIRROR_CANCEL_TIMEOUT_MS, MIRROR_REFUSED_RETRY_MS } from "./task-dispatcher-remote-node";
import { harness, poll, flush, MACHINE, PID } from "./task-dispatcher-remote-node-test-support";

function closedMirror(h: ReturnType<typeof harness>, id: string, runId: string) {
  const ts = new Date(h.nowMs()).toISOString();
  h.db.run(
    `INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at, dispatch_attempts, machine_id, node_run_id)
     VALUES (?, ?, 'closed card', '', 'done', ?, ?, 0, ?, ?)`,
    [id, PID, ts, ts, MACHINE, runId],
  );
}

describe("retireClosedMirrors", () => {
  it("a 409 on the first mirror does not stop the second from being archived, and is retried only after the delay", async () => {
    const asked: string[] = [];
    const logs: string[] = [];
    const h = harness({
      cancelRun: async (runId: string) => {
        asked.push(runId);
        if (runId === "run-a") throw new NodeError("rejected", "blocks another card", 409);
      },
    }, { log: (m: string) => { logs.push(m); } });
    closedMirror(h, "card-a", "run-a");
    closedMirror(h, "card-b", "run-b");

    await poll(h);
    await flush(50);
    expect(asked).toContain("run-b");

    await poll(h, 3);
    await flush(50);
    expect(asked.filter((r) => r === "run-a")).toHaveLength(1);
    expect(logs.filter((m) => m.includes("run-a"))).toHaveLength(1);

    h.advance(MIRROR_REFUSED_RETRY_MS + 1);
    await poll(h);
    await flush(50);
    expect(asked.filter((r) => r === "run-a")).toHaveLength(2);
  });

  it("a mute node (network error) still skips the rest of that node for the round", async () => {
    const asked: string[] = [];
    const h = harness({
      cancelRun: async (runId: string) => {
        asked.push(runId);
        throw new NodeError("unreachable", "no route", null);
      },
    });
    closedMirror(h, "card-a", "run-a");
    closedMirror(h, "card-b", "run-b");

    await poll(h);
    await flush(50);
    expect(asked).toHaveLength(1);
    expect(MIRROR_CANCEL_TIMEOUT_MS).toBeGreaterThan(0);
  });
});
