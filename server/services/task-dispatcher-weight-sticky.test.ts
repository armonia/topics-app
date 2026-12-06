/**
 * A card seen heavy once stays heavy: light -> heavy -> light -> heavy reads
 * must requeue it only the first time (412b40b1).
 *
 * @covers KANBAN-16
 */
import { describe, it, expect } from "bun:test";
import { createQueueSignals } from "./task-dispatcher-queue";
import type { Task } from "./tasks";

function setup() {
  const store = { weight: null as string | null };
  let requeues = 0;
  const noop = new Proxy(() => undefined, { get: () => noop, apply: () => undefined }) as never;
  const svc = {
    setDispatchWeight: ({ weight }: { weight: string | null }) => { store.weight = weight; return {} as Task; },
    get: () => ({ task: { id: "t1", status: "in_progress", assignedTopicId: null } }),
    release: () => { requeues++; return { id: "t1" } as Task; },
  };
  const ctx = {
    core: {
      capHeldNoted: new Set(), clock: () => 0, deps: { svc, broadcast: () => {}, emit: () => {} }, evaluateNight: () => false,
      graceTimers: new Map(), heavyHeldNoted: new Set(), inFlight: new Set(), log: () => {}, pendingResume: new Map(), shared: {},
    },
    admission: noop, usage: noop,
  };
  const q = createQueueSignals(ctx as never);
  const read = (w: string) => q.absorbWeight({ id: "t1", dispatchWeight: store.weight } as Task, w);
  return { read, store, requeues: () => requeues };
}

describe("absorbWeight stickiness", () => {
  it("requeues a heavy card once even when reads flip light/heavy", () => {
    const s = setup();
    for (const w of ["light", "heavy", "light", "heavy", "light", "heavy"]) s.read(w);
    expect(s.requeues()).toBe(1);
    expect(s.store.weight).toBe("heavy");
  });
});
