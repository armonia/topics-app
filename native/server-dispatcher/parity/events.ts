/** Parity of `task-dispatcher-events.ts`. */
import { describe, test } from "bun:test";
import type { Driver } from "../driver";
import { decideNight } from "../../../server/services/night-mode";
import { same, type Scenario } from "./flow";

const TOPIC = "abcdefgh-1";
const card = (id: string, extra: Record<string, unknown> = {}) => ({ id, extra: { labels: [], ...extra } });
const s = (name: string, cards: Scenario["cards"], steps: Scenario["steps"], extra: Partial<Scenario> = {}): Scenario =>
  ({ name, cards, steps, ...extra, script: { graceMs: 100_000, ...extra.script } });
const enter = (id: string, project?: string) => ({ op: "enterTodo", id, ...(project ? { project } : {}) });
const policy = (id: string) => ({ id, maxDurationMs: 60_000, mode: "owner" });

const SCENARIOS: Scenario[] = [
  s("enter todo: queued chip", [card("a")], [enter("a")]),
  s("enter todo: unassigned board", [card("a", { projectId: "_none" })], [enter("a", "_none")]),
  s("enter todo: auto dispatch off", [card("a")], [enter("a")], { settings: { autoDispatch: false } }),
  s("enter todo: a step", [card("a", { parentTaskId: "p" })], [enter("a")]),
  s("enter todo: unknown card", [card("a")], [enter("ghost")]),
  s("enter todo: blocked", [card("x", { status: "backlog" }), card("a", { blockedByTaskId: "x" })], [enter("a")]),
  s("enter todo: scheduled", [card("a", { scheduled: true })], [enter("a")]),
  s("enter todo: a card still bound is released", [card("a", { assignedTopicId: TOPIC, status: "todo" })], [enter("a")]),
  s("enter todo: inactive server, plain card", [card("a")], [enter("a")], { script: { inactive: true } }),
  s("enter todo: inactive server, mirror card", [card("a", { assignedTopicId: "node-run:1" })], [enter("a")], { script: { inactive: true } }),
  s("leave todo: queued chip goes", [card("a", { dispatchState: "queued", status: "backlog" })], [{ op: "leaveTodo", id: "a" }]),
  s("leave todo: working chip stays", [card("a", { dispatchState: "working" })], [{ op: "leaveTodo", id: "a" }]),
  s("leave todo: in flight keeps queued", [card("a", { dispatchState: "queued" })], [{ op: "flight", id: "a", session: "topic:1" }, { op: "leaveTodo", id: "a" }]),
  s("leave todo: no card", [card("a")], [{ op: "leaveTodo", id: "ghost" }]),
  s("defer a wait", [card("a", { status: "in_progress" })], [{ op: "defer", id: "a", reason: "ci", minutes: 5 }]),
  s("defer a machine wait with mail and a card", [card("a", { status: "in_progress" })], [{ op: "defer", id: "a", reason: "mail", byMachine: true, mail: ["2096-01-01T00:00:00.000Z", "w1"], untilTaskId: "b" }]),
  s("defer with an empty card id", [card("a", { status: "in_progress" })], [{ op: "defer", id: "a", reason: "r", untilTaskId: "" }]),
  s("defer a done card", [card("a", { status: "done" })], [{ op: "defer", id: "a", reason: "r" }]),
  s("defer an unknown card", [card("a")], [{ op: "defer", id: "ghost", reason: "r" }]),
  s("blocker done releases the waiting ones", [card("x", { status: "done" }), card("a", { blockedByTaskId: "x" }), card("b", { blockedByTaskId: "x", status: "backlog" }), card("c", { blockedByTaskId: "x", parentTaskId: "p" }), card("d", { blockedByTaskId: "x", deliveryBranch: "board/d", deliveryCommit: "abc", deliveryFilesChanged: 1, status: "todo" })], [{ op: "blockerDone", id: "x" }]),
  s("shutdown marks and forgets", [card("a", { status: "in_progress" }), card("b", { status: "in_progress" })], [{ op: "flight", id: "a", session: "topic:1" }, { op: "flight", id: "b", session: "" }, { op: "markInterrupted", by: "land" }, { op: "shutdown" }]),
  s("nothing in flight marks nothing", [card("a")], [{ op: "markInterrupted", by: "land" }]),
  s("cancel a todo", [card("a")], [{ op: "cancel", id: "a", outcome: "o" }], { script: { abortTurn: true, delegatedPhase: 1 } }),
  s("cancel a running card: abort, release", [card("a", { status: "in_progress", assignedTopicId: TOPIC })], [{ op: "flight", id: "a", session: "topic:abcdefgh" }, { op: "cancel", id: "a", outcome: "o" }], { script: { abortTurn: true, delegatedPhase: 1 } }),
  s("cancel a running card with no slot", [card("a", { status: "in_progress", assignedTopicId: TOPIC })], [{ op: "cancel", id: "a", outcome: "o" }], { script: { abortTurn: true, delegatedPhase: 1 } }),
  s("cancel without an abort", [card("a", { status: "in_progress", assignedTopicId: TOPIC })], [{ op: "cancel", id: "a", outcome: "o" }]),
  s("cancel a delivered card", [card("a", { status: "review" })], [{ op: "cancel", id: "a", outcome: "o" }]),
  s("revoke a capability", [card("a", { delegatedStartCapabilityId: "cap" }), card("b", { delegatedStartCapabilityId: "other" }), card("c", { delegatedStartCapabilityId: "cap", status: "done" })], [{ op: "revoke", capability: "cap" }], { script: { abortTurn: true, delegatedPhase: 1, delegated: { a: policy("cap") } } }),
];

const NIGHT: Scenario[] = [
  { name: "night off", enabled: false },
  { name: "night on, idle", enabled: true },
].map((n) => {
  const decision = decideNight({ enabled: n.enabled, untilHHMM: null, startedAt: null, now: new Date(), load1: 0, cores: 1, busySessions: 0 });
  return s(n.name, [card("a")], [{ op: "night" }], { settings: { nightMode: n.enabled }, script: { night: decision } });
});

export function eventsCases(driver: Driver): void {
  describe("board events", () => {
    for (const scenario of [...SCENARIOS, ...NIGHT]) test(scenario.name, async () => { await same(driver, scenario); });
  });
}
