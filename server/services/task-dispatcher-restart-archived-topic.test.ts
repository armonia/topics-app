/**
 * A CARD'S OWN TOPIC IS BORN ARCHIVED: a lossless restart must still resume its turn.
 *
 * 18/12 on a permanent node: the shutdown said «1 card tagliata a meta' turno» and the boot put the
 * card back in the queue, because the reconcile asked «is the topic live?» and an archived topic
 * is not. The card then restarted in a NEW topic and its conversation was lost.
 *
 * The bar: one card mid-turn, its topic archived (the normal state of a card topic), a shutdown,
 * a new dispatcher on the same database. The turn is adopted in place, not restarted.
 * @covers KANBAN-10
 */
import { describe, it, expect } from "bun:test";
import type { TurnEndInfo } from "../providers/stop-reason";
import { PID, harness, flush } from "./task-dispatcher-remote-node-test-support";

describe("a restart with a card whose topic is archived", () => {
  it("adopts the live turn in place and does not put the card back in the queue", async () => {
    const lines: string[] = [];
    const turnsFromScratch: string[] = [];
    const adopted = new Map<string, () => void>();
    let live = false;
    let archived = false;
    const h = harness({ bundle: new Uint8Array([1, 2, 3]) }, {
      runTurn: (sessionKey) => {
        turnsFromScratch.push(sessionKey);
        return new Promise<TurnEndInfo | void>(() => {});
      },
      // The same reading the boot wires: an archived topic is not live for dispatch...
      topicExists: () => !archived,
      // ...but it still exists, and that is what a card at work needs.
      topicPresent: () => true,
      hasLiveSession: async () => live,
      reattach: (sessionKey) => new Promise<TurnEndInfo | void>((resolve) => { adopted.set(sessionKey, () => resolve()); }),
      captureDelivery: async () => true,
      measureDelivery: async () => {},
      log: (m: string) => { lines.push(m); },
    });
    const ts = new Date(h.nowMs()).toISOString();
    h.db.run(
      `INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at, dispatch_attempts)
       VALUES ('card-1', ?, 'card', 'desc', 'todo', ?, ?, 0)`,
      [PID, ts, ts],
    );
    for (let i = 0; i < 3; i++) { await h.dispatcher.tick(PID); await flush(); }
    expect(h.dispatcher.isInFlight("card-1")).toBe(true);
    const topicId = h.svc.get("card-1")!.task.assignedTopicId;
    expect(turnsFromScratch.length).toBe(1);

    expect(h.dispatcher.markInterrupted("SIGTERM")).toBe(1);
    archived = true; // card topics are archived by construction
    live = true;
    const after = h.restart();
    await after.reconcile({ reason: "boot" });
    await flush(40);

    expect(turnsFromScratch.length).toBe(1);
    expect(adopted.size).toBe(1);
    const t = h.svc.get("card-1")!.task;
    expect(t.status).toBe("in_progress");
    expect(t.assignedTopicId).toBe(topicId);
    expect(lines.find((l) => l.startsWith("riavvio:"))).toContain("0 rimesse in coda");
  });
});
