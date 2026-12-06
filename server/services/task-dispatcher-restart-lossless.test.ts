/**
 * A RESTART LOSES NOTHING: N turns alive at SIGTERM, N turns resumed after it.
 *
 * 06/12, 21:15: the shutdown said «7 card tagliate a meta' turno», the boot said  allow-italian: quoted log line
 * «4 riprese». The other three were node cards whose run was still open: they
 * were reattached, but counted nowhere, so the log read as three cards lost. And
 * a node that does not answer the boot's read (timeout, unreachable) had its run
 * cancelled and redone from scratch (b8599947, e6e7045a, 9921f549 from 04/12).
 *
 * The bar: N turns alive (local native turns living in their own process, a node
 * run that answers, a node run whose node is silent at boot), a shutdown, a new
 * dispatcher on the same database. Every card is resumed in place, none from
 * scratch, no node run cancelled or created again, the boot line counts N, and
 * every delivery still lands in review.
 * @covers KANBAN-10
 */
import { describe, it, expect } from "bun:test";
import { NodeError } from "./node-client";
import type { TurnEndInfo } from "../providers/stop-reason";
import { PID, MACHINE, report, harness, flush } from "./task-dispatcher-remote-node-test-support";

describe("a restart with N live turns resumes N turns, without loss", () => {
  it("local native turns are adopted live, node runs reattached (silent node included), the boot counts all N, every delivery lands", async () => {
    // Node runs: run-1 answers, run-2's node is silent at boot, then answers.
    const phase: Record<string, "running" | "silent" | "review"> = {};
    const lines: string[] = [];
    const turnsFromScratch: string[] = [];
    const adopted = new Map<string, () => void>();
    let live = false;
    const h = harness({
      bundle: new Uint8Array([1, 2, 3]),
      readRun: (runId) => {
        const p = phase[runId] ?? "running";
        if (p === "silent") return Promise.reject(new NodeError("unreachable", "read run: Unable to connect", null));
        if (p === "review") {
          return Promise.resolve(report({
            status: "review", deliveryBranch: `topics/${runId}`, deliveryCommit: "deadbeefdeadbeef", baseSha: "abcdef0123456789",
          }));
        }
        return Promise.resolve(report({ status: "in_progress" }));
      },
    }, {
      // Before the restart a local turn never ends: it is alive at SIGTERM.
      runTurn: (sessionKey) => {
        turnsFromScratch.push(sessionKey);
        return new Promise<TurnEndInfo | void>(() => {});
      },
      topicExists: () => true,
      // native-detached: the turn lives in its own process and survives the server.
      hasLiveSession: async () => live,
      reattach: (sessionKey) => new Promise<TurnEndInfo | void>((resolve) => { adopted.set(sessionKey, () => resolve()); }),
      captureDelivery: async () => true,
      measureDelivery: async () => {},
      log: (m: string) => { lines.push(m); },
    });
    const ts = new Date(h.nowMs()).toISOString();
    const seed = (id: string, machine: string | null) => h.db.run(
      `INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at, dispatch_attempts, machine_id)
       VALUES (?, ?, ?, 'desc', 'todo', ?, ?, 0, ?)`,
      [id, PID, "card " + id, ts, ts, machine],
    );
    seed("local-1", null);
    seed("local-2", null);
    seed("node-1", MACHINE);
    seed("node-2", MACHINE);
    h.svc.updateBoardSettings(PID, { maxAgents: 9 });
    for (let i = 0; i < 4; i++) { await h.dispatcher.tick(PID); await flush(); }

    const ids = ["local-1", "local-2", "node-1", "node-2"];
    for (const id of ids) expect(h.dispatcher.isInFlight(id)).toBe(true);
    const created = h.calls.filter((c) => c === "create").length;
    expect(created).toBe(2);
    expect(turnsFromScratch.length).toBe(2);
    const runOf = (id: string) => h.svc.nodeRunOf(id)!;

    // SIGTERM: N cards in flight, N marked.
    expect(h.dispatcher.markInterrupted("SIGTERM")).toBe(4);

    // Boot: the local turns are still running in their process, node-2's node is silent.
    live = true;
    phase[runOf("node-2")] = "silent";
    const after = h.restart();
    await after.reconcile({ reason: "boot" });
    await flush(40);

    // Nothing redone: no turn from scratch, no node run cancelled or created again.
    expect(turnsFromScratch.length).toBe(2);
    expect(h.calls.filter((c) => c === "create").length).toBe(created);
    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(false);
    expect(adopted.size).toBe(2);
    for (const id of ids) expect(h.svc.get(id)!.task.status).toBe("in_progress");
    // The boot line accounts for every card it found alive.
    const boot = lines.filter((l) => l.startsWith("riavvio:"));
    expect(boot.length).toBe(1);
    expect(boot[0]).toContain("riavvio: 3 riprese (2 in diretta, 0 da capo, 1 sul nodo), 1 su un nodo muto");
    expect(boot[0]).toContain("0 rimesse in coda");

    // Deliveries: the local agents move their cards to review and their turns end,
    // both node runs (the silent one included, once its node answers) reach review.
    for (const id of ["local-1", "local-2"]) {
      h.svc.update({ taskId: id, actor: "agent", by: "claude", patch: { status: "review", summary: "fatto" } });
    }
    for (const end of adopted.values()) end();
    phase[runOf("node-1")] = "review";
    phase[runOf("node-2")] = "review";
    for (let i = 0; i < 3; i++) { await after.reconcile({ reason: "poll" }); await flush(40); }

    for (const id of ids) expect(h.svc.get(id)!.task.status).toBe("review");
    expect(turnsFromScratch.length).toBe(2);
    expect(h.calls.filter((c) => c === "create").length).toBe(created);
  });
});
