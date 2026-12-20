/**
 * The only machine that fits a card is never skipped when its run stalls: the card
 * stays eligible there, and the SECOND stall goes to review with the reason (15/12:
 * an os:linux card sat in the queue for 6 hours, the cloud being the only Linux machine).
 *
 * Kept apart from `task-dispatcher-remote-node.test.ts`, which sits at its size ceiling.
 *
 * @covers KANBAN-76
 */
import { describe, it, expect } from "bun:test";
import { TASK, MACHINE, report, harness, poll, dispatch } from "./task-dispatcher-remote-node-test-support";
import type { OverflowMachine } from "./dispatch-overflow";

const NO_MODEL = 'No coding agent is available for model "claude-sonnet-5-5".';
const machine = (id: string, os: "linux" | "macos", online = true): OverflowMachine => ({
  id, name: id, kind: "node", online, capabilities: { os, tools: [], secrets: [] },
});

function stalledHarness(machines: OverflowMachine[]) {
  const h = harness(
    { readRun: () => Promise.resolve(report({ status: "backlog", dispatchState: "failed", reason: NO_MODEL })) },
    { overflowMachines: () => machines },
  );
  h.seed();
  h.svc.update({ taskId: TASK, actor: "human", by: "person", patch: { requires: ["os:linux"] } });
  return h;
}

describe("unica macchina idonea", () => {
  it("la prima volta la card resta idonea sul nodo (nessuna esclusione), la seconda va in review col motivo", async () => {
    const h = stalledHarness([machine(MACHINE, "linux"), machine("mac", "macos")]);
    await dispatch(h);
    await poll(h);

    let t = h.task();
    expect(t.status).toBe("todo");
    expect(t.machineId ?? null).toBeNull();
    expect(t.overflowSkipMachines ?? []).not.toContain(MACHINE);
    expect(h.comments().some((c) => c.content.startsWith("Unica macchina idonea"))).toBe(true);

    h.svc.update({ taskId: TASK, actor: "human", by: "person", patch: { machineId: MACHINE } });
    await dispatch(h);
    await poll(h);

    t = h.task();
    expect(t.status).toBe("review");
    expect(t.overflowSkipMachines ?? []).not.toContain(MACHINE);
    expect(h.comments().at(-1)!.content).toContain("unica macchina online");
  });

  it("con un'altra macchina idonea online il nodo si esclude come prima", async () => {
    const h = stalledHarness([machine(MACHINE, "linux"), machine("linux-2", "linux")]);
    await dispatch(h);
    await poll(h);

    const t = h.task();
    expect(t.status).toBe("todo");
    expect(t.overflowSkipMachines).toContain(MACHINE);
  });

  it("un'altra macchina idonea ma offline non conta: il nodo resta idoneo", async () => {
    const h = stalledHarness([machine(MACHINE, "linux"), machine("linux-2", "linux", false)]);
    await dispatch(h);
    await poll(h);

    expect(h.task().overflowSkipMachines ?? []).not.toContain(MACHINE);
  });
});
