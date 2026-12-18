/** @covers HOLD-READ-01 */
/** @covers HOLD-BINDING-01 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createProviderHold, HOLD_READ_TTL_MS } from "./task-dispatcher-hold";
import type { DispatcherCtx } from "./task-dispatcher-context";
import type { Task } from "./tasks";
import { clearPlanUsage, clearProviderHold, recordPlanUsage, resetProviderHoldStore, setProviderHold } from "../lib/provider-hold";

beforeEach(() => { resetProviderHoldStore(); clearProviderHold(); clearPlanUsage(); });
afterEach(() => { clearProviderHold(); clearPlanUsage(); });

function build() {
  let now = 1_000_000;
  let boardReads = 0;
  let freeReads = 0;
  let chatReads = 0;
  const deps = {
    svc: { getBoardSettings: () => { boardReads++; return { dispatchTopicsRouting: null }; }, get: () => null },
    automaticModelAvailable: () => { freeReads++; return false; },
    liveClientTurn: () => { chatReads++; return false; },
    resolveTaskProvider: () => "claude-code",
  };
  const ctx = { core: { clock: () => now, deps, log: () => {}, shared: {} } } as unknown as DispatcherCtx;
  const hold = createProviderHold(ctx);
  return { hold, chatReads: () => chatReads, reads: () => ({ boardReads, freeReads }), advance: (ms: number) => { now += ms; } };
}
// An unassigned card: the shape the tick, the queue chip and the resume send through the plan wait.
const task = { id: "t1", projectId: "p", assignedTopicId: null, priority: 0 } as unknown as Task;

test("a wall up: board settings and the free-runtime answer are read once for many cards, again after the TTL", () => {
  setProviderHold({ untilMs: Date.now() + 3_600_000, window: "five_hour", reason: "wall" });
  const h = build();
  for (let i = 0; i < 50; i++) expect(h.hold.taskPlanWait(task, undefined, false, true)).not.toBeNull();
  expect(h.reads()).toEqual({ boardReads: 1, freeReads: 1 });
  h.advance(HOLD_READ_TTL_MS + 1);
  h.hold.taskPlanWait(task, undefined, false, true);
  expect(h.reads()).toEqual({ boardReads: 2, freeReads: 2 });
});

test("the live client chat answer is read once for many starting cards, again after the TTL", () => {
  recordPlanUsage({ fiveHour: { utilization: 72, resetsAtMs: Date.now() + 3_600_000 }, sevenDay: null });
  const h = build();
  const spy = h.hold as unknown as { taskPlanWait: (t: Task, m?: string, s?: boolean, q?: boolean) => unknown };
  for (let i = 0; i < 50; i++) spy.taskPlanWait(task, undefined, true, true);
  expect(h.chatReads()).toBe(1);
  h.advance(HOLD_READ_TTL_MS + 1);
  spy.taskPlanWait(task, undefined, true, true);
  expect(h.chatReads()).toBe(2);
});
