/**
 * A node that refuses a resend because an old copy still blocks a live card
 * is alive: the card says why and leaves that node (card 2a0d258a).
 *
 * @covers KANBAN-77
 */
import { describe, it, expect, afterEach } from "bun:test";
import { createNodeClient } from "./node-client";
import { wakeBreaker } from "./wake-breaker";
import { hangBreaker } from "./task-dispatcher-remote-node";
import { TASK, MACHINE, BASE_URL, harness, dispatch } from "./task-dispatcher-remote-node-test-support";

afterEach(() => {
  wakeBreaker.success(MACHINE);
  hangBreaker.success(MACHINE);
});

describe("blocking copy refusal", () => {
  it("the node answers the real 409 of a blocking copy: not a silent node, the note names the blocker, no retry on that node", async () => {
    let calls = 0;
    const client = createNodeClient({
      fetch: async () => new Response(JSON.stringify({
        error: "archiving old-copy-id would leave 1 unfinished card(s) waiting on a blocker (blockedByTaskId) that goes away: \"waits for copy\" [14c613a9]. Finish or archive those cards first, or point them at another blocker.",
        code: "blocks_live_dependent",
      }), { status: 409 }),
      now: () => 0, wait: async () => {}, version: "1", hostname: "h",
    } as never);
    const h = harness({
      createRun: () => {
        calls++;
        return client.createRun({ baseUrl: BASE_URL, token: "t", body: { originTaskId: TASK, originUrl: "u", text: "x", description: "d", model: null, effort: null } }) as never;
      },
    });
    h.seed();

    await dispatch(h);
    await dispatch(h);

    const t = h.task();
    expect(t.dispatchError).not.toBe("node_unreachable");
    expect(t.dispatchDeferredUntil ?? null).toBeNull();
    expect(t.machineId ?? null).toBeNull();
    expect(calls).toBe(1);
    // The exclusion that keeps the next round off that node: without it the queue sends the card back.
    expect(t.overflowSkipMachines ?? []).toContain(MACHINE);
    const notes = h.svc.get(TASK)?.comments.map((c) => c.content).join("\n") ?? "";
    expect(notes).toContain("14c613a9");
    expect(notes).toContain("è vivo");
    expect(notes).not.toContain("non risponde");
  });
});
