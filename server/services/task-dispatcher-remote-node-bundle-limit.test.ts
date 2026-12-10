/**
 * A carried branch whose bundle does not fit the node is dropped before sending: the card goes
 * back to the queue with no fixed machine instead of meeting a 413.
 *
 * @covers KANBAN-76
 */
import { describe, it, expect } from "bun:test";
import { NodeError } from "./node-client";
import { TASK, harness, dispatch } from "./task-dispatcher-remote-node-test-support";

describe("bundle del ramo sopra il limite del nodo", () => {
  it("ramo con bundle sopra il limite: nessun invio col bundle, la card torna in coda senza macchina fissa", async () => {
    const bodies: unknown[] = [];
    const h = harness({
      ensureBranchOnOrigin: async () => ({ ok: true }),
      // 155 MB of bytes are about 207 MB once base64 is applied: over the node's limit.
      bundleBranch: async () => new Uint8Array(155 * 1024 * 1024),
      createRun: () => {
        bodies.push(1);
        return Promise.reject(new NodeError("branch_unreachable", "branch not on origin"));
      },
    });
    h.seed();
    h.db.run("UPDATE tasks SET delivery_branch = 'topics/x' WHERE id = ?", [TASK]);

    await dispatch(h);

    // Only the first, bundle-less attempt went out: the heavy one was dropped before sending.
    expect(bodies.length).toBe(1);
    const t = h.task();
    expect(t.status).toBe("todo");
    expect(t.machineId ?? null).toBeNull();
    const notes = h.svc.get(TASK)?.comments.map((c) => c.content).join("\n") ?? "";
    expect(notes).toContain("troppo grande");
  });
});
