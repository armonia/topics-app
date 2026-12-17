/** @covers HOLD-BINDING-01 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createProviderHold, TOPIC_BINDING_TTL_MS } from "./task-dispatcher-hold";
import type { DispatcherCtx } from "./task-dispatcher-context";
import type { Task } from "./tasks";
import { clearPlanUsage, clearProviderHold, resetProviderHoldStore, setProviderHold } from "../lib/provider-hold";

beforeEach(() => { resetProviderHoldStore(); clearProviderHold(); clearPlanUsage(); });
afterEach(() => { clearProviderHold(); clearPlanUsage(); });

function build() {
  let now = 1_000_000;
  let reads = 0;
  const deps = {
    topicModelSelection: () => { reads++; return { provider: "claude-code" }; },
    svc: { getBoardSettings: () => ({ dispatchTopicsRouting: null }), get: () => null },
  };
  const ctx = { core: { clock: () => now, deps, log: () => {}, shared: {} } } as unknown as DispatcherCtx;
  const hold = createProviderHold(ctx);
  return { hold, reads: () => reads, advance: (ms: number) => { now += ms; } };
}
const task = { id: "t1", projectId: "p", assignedTopicId: "topic-1", priority: 0 } as unknown as Task;

test("a wall up: the topic binding is read once for many cards, again after the TTL", () => {
  setProviderHold({ untilMs: Date.now() + 3_600_000, window: "five_hour", reason: "wall" });
  const h = build();
  for (let i = 0; i < 50; i++) expect(h.hold.taskPlanWait(task, undefined, false, true)).not.toBeNull();
  expect(h.reads()).toBe(1);
  h.advance(TOPIC_BINDING_TTL_MS + 1);
  h.hold.taskPlanWait(task, undefined, false, true);
  expect(h.reads()).toBe(2);
});
